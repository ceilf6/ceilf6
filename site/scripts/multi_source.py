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

import agy_session_sync as sync

SKIP_USER_PREFIXES = ('# AGENTS.md instructions', '<environment_context>', '<skill>',
                      '<permissions instructions>', '<turn_aborted>',
                      '<subagent_notification>', '<system-reminder>')
RESEARCHER_PREFIX = '研究员'
MAX_MODEL_NAME_LEN = 80


def format_model_label(tool_label, model='', *, attached=False):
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
        parts.append(RESEARCHER_PREFIX)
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
    """Incremental reader of one append-only JSONL log. Never writes to it."""

    def __init__(self, session_id, *, attached=False):
        self.id = session_id
        self.attached = bool(attached)
        self.path = None
        self.reset()

    def reset(self):
        self.offset = 0
        self.inode = None
        self.tail = b''
        self.model = ''
        self.rows = {}

    @classmethod
    def locate(cls, session_id):
        for pattern in cls.patterns:
            for path in Path.home().glob(pattern.format(id=session_id)):
                return path
        return None

    def read(self):
        if self.path is None or not self.path.is_file():
            # Moved to an archive, or pruned by its tool. Allocated positions stay.
            self.path = self.locate(self.id)
            if self.path is None:
                return self.rows
        stat = self.path.stat()
        with self.path.open('rb') as f:
            f.seek(self.offset - len(self.tail))
            if (self.inode != stat.st_ino or stat.st_size < self.offset
                    or f.read(len(self.tail)) != self.tail):
                self.reset()
                f.seek(0)
            self.inode = stat.st_ino
            while True:
                line = f.readline()
                if not line.endswith(b'\n'):
                    break
                self.consume(json.loads(line))
                self.offset = f.tell()
                self.tail = (self.tail + line[-96:])[-96:]
        return self.rows

    def emit(self, key, kind, text, when, model):
        if not text or not key:
            return
        if self.attached:
            model_name = format_model_label(
                self.label, model if kind == 'assistant' else '', attached=True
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
    patterns = ('.codex/sessions/**/rollout-*{id}.jsonl',
                '.codex/archived_sessions/rollout-*{id}.jsonl')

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
    def locate(cls, session_id):
        token = base64.urlsafe_b64encode(session_id.encode()).decode().rstrip('=')
        for path in Path.home().glob(f'.minimax/v2/sessions/*/*/*/*-session_{token}/messages.jsonl'):
            return path
        return None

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


def label_agy(row, *, attached=False):
    if attached:
        raw_model = row.get('modelName') if row['kind'] == 'assistant' else ''
        label = format_model_label('agy', raw_model, attached=True)
        return dict(row, modelName=label, _rawDigest='researcher:agy:' + row['_rawDigest'])
    if row['kind'] != 'assistant':
        return row
    label = format_model_label('agy', row.get('modelName') or '', attached=False)
    return dict(row, modelName=label, _rawDigest='agy:' + row['_rawDigest'])


class AgySource:
    """An additional agy session. Same collection scope as a page's own agy session."""

    def __init__(self, session_id, *, attached=False):
        self.id = session_id
        self.attached = bool(attached)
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
        rows = {digest(f'agy:{self.id}:{i}'): label_agy(row, attached=self.attached)
                for i, row in sorted(result.raw_steps_by_index.items()) if row['status'] != 'running'}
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
        # The directory is deliberately unreadable as a transcript, so a sync script
        # without this module skips the page instead of overwriting merged rows.
        self.ledger = Path(cfg['transcript_path'])/'slots.json'
        self.state_path, _ = sync.session_state_paths(
            Path(state_dir), cfg['slug'], cfg['source_tool'], cfg['source_session_id'])
        owner = (cfg['source_tool'], cfg['source_session_id'])
        self.sources = [
            SOURCES[s['tool']](s['id'], attached=((s['tool'], s['id']) != owner))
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


def attach(item, tool, session_id, config_path):
    """Add one session to a config item in place."""
    if tool not in SOURCES:
        raise SystemExit(f'Unsupported source tool {tool!r}. Choose from: {", ".join(SOURCES)}.')
    if not re.fullmatch(r'[0-9A-Za-z_-]+', session_id):
        raise SystemExit('Invalid session id.')
    sources = item.setdefault('sources', [])
    if dict(tool=tool, id=session_id) in sources or (
            tool == 'agy' == item['source_tool'] and session_id == item['source_session_id']):
        raise SystemExit(f'{tool}:{session_id} is already on this page.')
    if SOURCES[tool].locate(session_id) is None:
        raise SystemExit(f'No local log found for {tool}:{session_id}.')
    sources.append(dict(tool=tool, id=session_id))
    item['transcript_path'] = str(config_path.parent/'paired'/item['slug'])
