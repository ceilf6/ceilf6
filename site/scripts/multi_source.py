"""Merge any number of agy, Codex, Claude Code and MiniMax Code sessions into one page.

The page keeps the identity it was registered with (`source_tool` +
`source_session_id`). Every other session is listed in the config item's
`sources`. A ledger gives each merged message a permanent position, so rows that
are already online never move.
"""
import base64
import hashlib
import json
import re
from bisect import bisect_left
from datetime import datetime, timezone
from pathlib import Path
import sys
import time

import agy_session_sync as sync

SKIP_USER_PREFIXES = ('# AGENTS.md instructions', '<environment_context>', '<skill>',
                      '<permissions instructions>', '<turn_aborted>',
                      '<subagent_notification>', '<system-reminder>')
RESEARCHER_PREFIX = '研究员'
READER_PREFIX = '阅读员'
VALID_ATTACHED_ROLES = ('researcher', 'reader')
ROLE_PREFIXES = {
    'researcher': RESEARCHER_PREFIX,
    'reader': READER_PREFIX,
}
MAX_MODEL_NAME_LEN = 80


def normalize_attached_role(role=None):
    if role is None or role == '':
        return 'researcher'
    clean = str(role).strip().lower()
    if clean in ROLE_PREFIXES:
        return clean
    raise ValueError(
        f'Unsupported attached role {role!r}. Choose from: {", ".join(VALID_ATTACHED_ROLES)}.'
    )


def safe_attached_role(role=None):
    try:
        return normalize_attached_role(role)
    except ValueError as exc:
        print(f'[agy-sync] {exc} Falling back to researcher.', file=sys.stderr)
        return 'researcher'


def format_model_label(tool_label, model='', *, attached=False, role='researcher'):
    clean_tool = sync.strip_illegal_control_chars(
        str(tool_label or ''), allow_newlines=False
    ).strip()
    clean_model = sync.strip_illegal_control_chars(
        str(model or ''), allow_newlines=False
    ).strip()
    if clean_tool and clean_model.startswith(clean_tool + ' · '):
        clean_model = clean_model[len(clean_tool) + 3:].strip()
    parts = []
    if attached:
        parts.append(ROLE_PREFIXES[normalize_attached_role(role)])
    if clean_tool:
        parts.append(clean_tool)
    if clean_model:
        parts.append(clean_model)
    label = ' · '.join(parts)
    if len(label) <= MAX_MODEL_NAME_LEN:
        return label
    return label[:MAX_MODEL_NAME_LEN].rstrip(' ·')


def timestamp(value):
    try:
        return datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()
    except (ValueError, AttributeError):
        return float('inf')


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def scrub(text):
    # Avoid rendering local absolute links, raw credentials or internal annotations.
    text = re.sub(r'<oai-mem-citation>.*?</oai-mem-citation>', '', text, flags=re.S)
    text = re.sub(r'(?:file://)?/Users/[^\s)\x60\]<>"]+', '[本地路径]', text)
    text = re.sub(r'csync_[\w.-]+', '[已隐藏]', text)
    return text.strip()


class LogSource:
    """Incremental reader of append-only JSONL log file(s). Never writes to them."""

    LOCATE_CACHE_TTL_SEC = 30.0

    def __init__(self, session_id, *, attached=False, role='researcher'):
        self.id = session_id
        self.attached = bool(attached)
        self.role = normalize_attached_role(role)
        self.path = None
        self._located_paths = []
        self._located_at = None
        self.reset()

    def reset(self):
        self.offset = 0
        self.inode = None
        self.tail = b''
        self.model = ''
        self.cursors = {}
        self.rows = {}

    @classmethod
    def locate(cls, session_id):
        all_paths = cls.locate_all(session_id)
        return all_paths[0] if all_paths else None

    @classmethod
    def locate_all(cls, session_id):
        if not hasattr(cls, 'patterns'):
            return []
        seen = set()
        found = []
        for pattern in cls.patterns:
            for path in sorted(Path.home().glob(pattern.format(id=session_id))):
                if path not in seen and path.is_file():
                    seen.add(path)
                    found.append(path)
        return found

    def _read_single_path(self, path, carry_model=''):
        cur = self.cursors.get(path) or dict(offset=0, inode=None, tail=b'', model=carry_model)
        stat = path.stat()
        needs_full_rescan = False
        with path.open('rb') as f:
            f.seek(max(0, cur['offset'] - len(cur['tail'])))
            if (cur['inode'] is not None and (cur['inode'] != stat.st_ino or stat.st_size < cur['offset']
                    or f.read(len(cur['tail'])) != cur['tail'])):
                needs_full_rescan = True
        if needs_full_rescan:
            return False
        self.offset = cur['offset']
        self.inode = stat.st_ino
        self.tail = cur['tail']
        self.model = cur['model'] or carry_model
        with path.open('rb') as f:
            f.seek(self.offset)
            while True:
                line = f.readline()
                if not line.endswith(b'\n'):
                    break
                self.consume(json.loads(line))
                self.offset = f.tell()
                self.tail = (self.tail + line[-96:])[-96:]
        self.cursors[path] = dict(offset=self.offset, inode=self.inode, tail=self.tail, model=self.model)
        return True

    def _discover_paths(self):
        now = time.monotonic()
        if (
            self._located_paths
            and self._located_at is not None
            and (now - self._located_at) < self.LOCATE_CACHE_TTL_SEC
            and all(p.is_file() for p in self._located_paths)
        ):
            return list(self._located_paths)
        paths = self.locate_all(self.id)
        if not paths:
            one = self.locate(self.id)
            paths = [one] if one is not None and one.is_file() else []
        self._located_paths = list(paths)
        self._located_at = now
        return paths

    def read(self):
        paths = self._discover_paths()
        if not paths:
            return self.rows
        self.path = paths[-1]
        for stale in [p for p in self.cursors if p not in paths]:
            del self.cursors[stale]
        carry_model = ''
        for p in paths:
            if not self._read_single_path(p, carry_model=carry_model):
                self.reset()
                carry_model = ''
                for p2 in paths:
                    self._read_single_path(p2, carry_model=carry_model)
                    carry_model = self.cursors[p2]['model'] or carry_model
                return self.rows
            carry_model = self.cursors[p]['model'] or carry_model
        return self.rows

    def emit(self, key, kind, text, when, model):
        if not text or not key:
            return
        if self.attached:
            model_name = format_model_label(
                self.label,
                model if kind == 'assistant' else '',
                attached=True,
                role=self.role,
            )
        else:
            model_name = (
                format_model_label(self.label, model, attached=False)
                if kind == 'assistant'
                else ''
            )
        step = dict(kind=kind, status='done', createdAtSource=when, contentMd=text,
                    modelName=model_name,
                    sourceUpdatedNs=int(timestamp(when)*1e9))
        step['_rawDigest'] = digest(json.dumps(step))
        self.rows.setdefault(digest(key), step)


class CodexSource(LogSource):
    label = 'Codex'
    patterns = ('.codex/sessions/**/rollout-*{id}*.jsonl',
                '.codex/archived_sessions/rollout-*{id}*.jsonl')

    @classmethod
    def locate_all(cls, session_id):
        exact_suffix = f'-{session_id}.jsonl'
        seg_marker = f'-{session_id}_'
        return [
            p for p in super().locate_all(session_id)
            if p.name.endswith(exact_suffix) or (seg_marker in p.name and p.name.endswith('.jsonl'))
        ]

    def consume(self, event):
        a = event.get('payload') or {}
        if not self.offset and (event.get('type') != 'session_meta' or a.get('id') != self.id):
            raise ValueError('wrong Codex session')
        if event['type'] == 'turn_context':
            self.model = str(a.get('model') or '')
        if (event['type'] != 'event_msg' or a.get('type') != 'item_completed'
                or a.get('thread_id') != self.id):
            return
        # Only completed UI messages. Never read response_item/tool/reasoning as text.
        item = a.get('item') or {}
        role = item.get('type')
        if role == 'UserMessage':
            kind = 'user'
        elif role == 'AgentMessage' and item.get('phase') in ('commentary', 'final_answer', None):
            kind = 'assistant'
        else:
            return
        wanted = 'text' if kind == 'user' else 'Text'
        text = '\n'.join(p['text'] for p in item.get('content', []) if p.get('type') == wanted
                         and isinstance(p.get('text'), str)).strip()
        if kind == 'user' and text.startswith(SKIP_USER_PREFIXES):
            return
        if kind == 'user' and text.startswith('<send_user_message_question_reply>'):
            try:
                data = json.loads(text.split('>', 1)[1].split('</send_user_message_question_reply>')[0])
                text = '\n'.join(x['answer'] for x in data if isinstance(x.get('answer'), str))
            except (AttributeError, TypeError, ValueError):
                return
        self.emit(item.get('id'), kind, scrub(text), event['timestamp'], self.model)


class ClaudeSource(LogSource):
    label = 'Claude'
    patterns = ('.claude/projects/*/{id}.jsonl',)

    def consume(self, event):
        kind = event.get('type')
        if (kind not in ('user', 'assistant', 'attachment') or event.get('sessionId') != self.id
                or any(event.get(k) for k in ('isMeta', 'isSidechain', 'isCompactSummary',
                                              'isApiErrorMessage'))):
            return
        # Only text typed by the person and visible replies: no thinking, tools or reminders.
        key, model = event.get('uuid'), ''
        if kind == 'assistant':
            content = event['message'].get('content')
            model = str(event['message'].get('model') or '')
            if model == '<synthetic>':
                return
        else:
            origin, content = event.get('origin'), (event.get('message') or {}).get('content')
            if kind == 'attachment':
                # A message sent while Claude is working is stored as an attachment.
                a = event.get('attachment') or {}
                if a.get('type') != 'queued_command' or a.get('isMeta'):
                    return
                origin, content, key = a.get('origin'), a.get('prompt'), a.get('source_uuid') or key
            if (origin or {}).get('kind') != 'human':
                return
            kind = 'user'
        if isinstance(content, str):
            content = [dict(type='text', text=content)]
        text = '\n'.join(p['text'] for p in content or [] if p.get('type') == 'text'
                         and isinstance(p.get('text'), str))
        text = re.sub(r'<system-reminder>.*?</system-reminder>', '', text, flags=re.S)
        text = re.sub(r'</?pasted_content[^>]*>', '', text)
        self.emit(key and 'claude:' + key, kind, scrub(text), event['timestamp'], model)


class McodeSource(LogSource):
    label = 'mcode'

    @classmethod
    def locate_all(cls, session_id):
        token = base64.urlsafe_b64encode(session_id.encode()).decode().rstrip('=')
        return [
            path
            for path in sorted(Path.home().glob(f'.minimax/v2/sessions/*/*/*/*-session_{token}/messages.jsonl'))
            if path.is_file()
        ]

    @classmethod
    def locate(cls, session_id):
        found = cls.locate_all(session_id)
        return found[0] if found else None

    def consume(self, event):
        msg = event.get('message') or {}
        role = msg.get('role')
        key = event.get('message_id')
        if role not in ('user', 'assistant') or not key:
            return
        ts = msg.get('timestamp')
        if isinstance(ts, (int, float)):
            when = datetime.fromtimestamp(ts / 1000, timezone.utc).isoformat().replace('+00:00', 'Z')
        else:
            when = str(ts or '')
        content = msg.get('content')
        if isinstance(content, str):
            content = [dict(type='text', text=content)]
        text = '\n'.join(p['text'] for p in content or [] if isinstance(p, dict)
                         and p.get('type') == 'text' and isinstance(p.get('text'), str))
        if role == 'assistant':
            if msg.get('stopReason') != 'stop':
                return
            model = str(msg.get('model') or '')
            if model == '<synthetic>':
                return
            self.emit('mcode:' + key, 'assistant', scrub(text), when, model)
            return
        text = re.sub(r'^PTC is enabled for this turn\.[^\n]*\n*', '', text)
        text = re.sub(r'<system-reminder>.*?</system-reminder>', '', text, flags=re.S)
        text = re.sub(r'</?pasted_content[^>]*>', '', text).strip()
        if text.startswith(SKIP_USER_PREFIXES):
            return
        self.emit('mcode:' + key, 'user', scrub(text), when, '')


def label_agy(row, *, attached=False, role='researcher'):
    norm_role = normalize_attached_role(role)
    if attached:
        raw_model = row.get('modelName') if row['kind'] == 'assistant' else ''
        label = format_model_label('agy', raw_model, attached=True, role=norm_role)
        digest_prefix = 'reader:agy:' if norm_role == 'reader' else 'researcher:agy:'
        return dict(row, modelName=label, _rawDigest=digest_prefix + row['_rawDigest'])
    if row['kind'] != 'assistant':
        return row
    label = format_model_label('agy', row.get('modelName') or '', attached=False)
    return dict(row, modelName=label, _rawDigest='agy:' + row['_rawDigest'])


class AgySource:
    """An additional agy session. Same collection scope as a page's own agy session."""

    def __init__(self, session_id, *, attached=False, role='researcher'):
        self.id = session_id
        self.attached = bool(attached)
        self.role = normalize_attached_role(role)
        self.adapter = sync.AgyTranscriptAdapter()
        self.corrupt_seen = {}
        self.ignored = set()

    @staticmethod
    def locate(session_id):
        path = sync.AgyTranscriptAdapter()._resolve_transcript_path(dict(source_session_id=session_id))
        return path if path.is_file() else None

    def read(self, corrupt_grace_sec, now_sec):
        result = self.adapter.scan(dict(source_session_id=self.id), corrupt_first_seen=self.corrupt_seen,
                                   ignored_corrupt_offsets=self.ignored,
                                   corrupt_grace_sec=corrupt_grace_sec, now_sec=now_sec)
        self.corrupt_seen = result.corrupt_first_seen
        self.ignored = result.newly_ignored_corrupt_offsets
        rows = {
            digest(f'agy:{self.id}:{i}'): label_agy(row, attached=self.attached, role=self.role)
            for i, row in sorted(result.raw_steps_by_index.items())
            if row['status'] != 'running'
        }
        return rows, result.discovered_env_vars


SOURCES = dict(agy=AgySource, codex=CodexSource, claude=ClaudeSource, mcode=McodeSource)


def merge(book, native, attached):
    """Place attached rows after the native step they followed.

    Slots are recorded before upload. A native patch or late gap always maps to
    the same remote row, even after restarts and offline catch-up.
    """
    high = book['high']
    slots = book['slots']
    assigned = {key for key, after in slots}
    fresh = sorted(((k, row) for k, row in attached.items() if k not in assigned),
                   key=lambda kv: timestamp(kv[1]['createdAtSource']))
    pending = iter(sorted(i for i in native if i > high))
    i = next(pending, None)
    for key, row in fresh:
        while i is not None and timestamp(native[i]['createdAtSource']) <= timestamp(row['createdAtSource']):
            high = i
            i = next(pending, None)
        slots.append([key, high])
    book['high'] = max(high, max(native, default=-1))
    afters = [a for _, a in slots]
    if (afters != sorted(afters) or any(a < book['base'] or a > book['high'] for a in afters)
            or len({key for key, _ in slots}) != len(slots)):
        raise ValueError('invalid slot ledger')
    result = {}
    for i, row in native.items():
        j = i + bisect_left(afters, i)
        result[j] = dict(row, stepIndex=j)
    for n, (key, after) in enumerate(slots, start=1):
        if key in attached:
            j = after + n
            if j in result:
                raise ValueError('step collision')
            result[j] = dict(attached[key], stepIndex=j)
    return result


class MultiSourceAdapter(sync.AgyTranscriptAdapter):
    def __init__(self, cfg, state_dir):
        super().__init__()
        self.state_dir = Path(state_dir)
        # The directory is deliberately unreadable as a transcript, so a sync script
        # without this module skips the page instead of overwriting merged rows.
        self.ledger = Path(cfg['transcript_path'])/'slots.json'
        self.state_path, _ = sync.session_state_paths(
            Path(state_dir), cfg['slug'], cfg['source_tool'], cfg['source_session_id'])
        owner = (cfg['source_tool'], cfg['source_session_id'])
        self.sources = [
            SOURCES[s['tool']](
                s['id'],
                attached=((s['tool'], s['id']) != owner),
                role=(safe_attached_role(s.get('role')) if (s['tool'], s['id']) != owner else 'researcher'),
            )
            for s in cfg['sources']
        ]

    def load_ledger(self, cfg, native):
        owner = f"{cfg['source_tool']}:{cfg['source_session_id']}"
        if self.ledger.is_file():
            book = json.loads(self.ledger.read_text())
            if (book['slug'], book['source']) != (cfg['slug'], owner):
                raise ValueError('ledger belongs to another page')
            return book
        # First merge. The worker holds the state lock and has just reconciled with the
        # server, so everything up to ack is online under its native index.
        ack = json.loads(self.state_path.read_text())['ack_step_index']
        if ack > max(native, default=-1):
            raise ValueError('slot ledger is missing for a merged page; restore it from backup')
        return dict(slug=cfg['slug'], source=owner, base=ack, high=ack, slots=[])

    def scan(self, session_cfg, **kwargs):
        cfg = dict(session_cfg)
        cfg.pop('transcript_path')
        if cfg['source_tool'] == 'agy':
            result = super().scan(cfg, **kwargs)
        else:
            result = sync.ScannedTranscriptResult(
                corrupt_first_seen=dict(kwargs['corrupt_first_seen']),
                newly_ignored_corrupt_offsets=set(kwargs['ignored_corrupt_offsets']))
        book = self.load_ledger(cfg, result.raw_steps_by_index)
        before = json.dumps(book)
        rows = {}
        for source in self.sources:
            if isinstance(source, AgySource):
                found, names = source.read(kwargs['corrupt_grace_sec'], kwargs['now_sec'])
                result.discovered_env_vars.update(names)
            else:
                found = source.read()
                for row in found.values():
                    result.discovered_env_vars.update(sync.scan_credential_env_vars(row['contentMd']))
            rows.update(found)
        result.raw_steps_by_index = merge(book, result.raw_steps_by_index, rows)
        if not self.ledger.is_file() or before != json.dumps(book):
            self.ledger.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            sync.atomic_save_session_state(self.ledger, book)
        return result


def attach(item, tool, session_id, config_path, *, role=None):
    """Add one session to a config item in place (or upgrade an attached source's role)."""
    if tool not in SOURCES:
        raise SystemExit(f'Unsupported source tool {tool!r}. Choose from: {", ".join(SOURCES)}.')
    if not re.fullmatch(r'[0-9A-Za-z_-]+', session_id):
        raise SystemExit('Invalid session id.')
    explicit_role = role is not None and str(role).strip() != ''
    try:
        norm_role = normalize_attached_role(role)
    except ValueError as exc:
        raise SystemExit(str(exc)) from exc

    owner = (item.get('source_tool'), item.get('source_session_id'))
    sources = item.setdefault('sources', [])
    if (tool, session_id) == owner and (
        tool == 'agy' or any(s.get('tool') == tool and s.get('id') == session_id for s in sources)
    ):
        raise SystemExit(f'{tool}:{session_id} is already on this page.')

    existing = next((s for s in sources if s.get('tool') == tool and s.get('id') == session_id), None)
    if existing is not None:
        existing_role = safe_attached_role(existing.get('role'))
        if not explicit_role or existing_role == norm_role:
            raise SystemExit(f'{tool}:{session_id} is already on this page.')
        if norm_role == 'reader':
            existing['role'] = 'reader'
        else:
            existing.pop('role', None)
        item['transcript_path'] = str(config_path.parent/'paired'/item['slug'])
        return

    if SOURCES[tool].locate(session_id) is None:
        raise SystemExit(f'No local log found for {tool}:{session_id}.')
    entry = dict(tool=tool, id=session_id)
    if norm_role != 'researcher':
        entry['role'] = norm_role
    sources.append(entry)
    item['transcript_path'] = str(config_path.parent/'paired'/item['slug'])
