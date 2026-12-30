import base64
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import multi_source as ms
import agy_session_sync as sync


def at(sec):
    return f'2026-12-24T06:07:{sec:02d}Z'


def step(n, sec):
    return dict(stepIndex=n, kind='assistant', modelName='m', status='done',
                createdAtSource=at(sec), _rawDigest=str(n))


def text(t):
    return dict(type='text', text=t)


class Transport:
    """Server double: rejects discontinuous writes, stores rows by index."""
    def __init__(self):
        self.ack, self.fail, self.rows, self.patch_count = -1, False, {}, 0

    def get_cursor(self, **kw):
        return sync.HttpSyncResponse(200, dict(exists=True, ackStepIndex=self.ack))

    def post_sync(self, data):
        body = json.loads(data)
        if body['steps']:
            if self.fail:
                self.fail = False
                return sync.HttpSyncResponse(503, {})
            if 'prevAckStepIndex' in body:
                assert body['prevAckStepIndex'] == self.ack
                for r in body['steps']:
                    assert r['stepIndex'] not in self.rows
                    self.rows[r['stepIndex']] = r
                self.ack = body['batchEndStepIndex']
            else:
                self.patch_count += len(body['steps'])
                for r in body['steps']:
                    assert 0 <= r['stepIndex'] <= self.ack
                    self.rows[r['stepIndex']] = r
        return sync.HttpSyncResponse(200, {'ackStepIndex': self.ack})

    def texts(self):
        assert sorted(self.rows) == list(range(len(self.rows)))
        return [self.rows[i]['contentMd'] for i in sorted(self.rows)]


class Home(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.home = Path(d.name)
        p = mock.patch.object(Path, 'home', return_value=self.home)
        p.start()
        self.addCleanup(p.stop)
        real = sync.AgyTranscriptAdapter.__init__
        def init(a):
            real(a)
            a.cli_root, a.ps_provider = self.home/'agy', lambda: []
        p = mock.patch.object(sync.AgyTranscriptAdapter, '__init__', init)
        p.start()
        self.addCleanup(p.stop)
        self.config = self.home/'cfg/config.json'
        self.net = Transport()
        self.n = 0

    def write(self, path, obj):
        path = self.home/path
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('a') as f:
            f.write(json.dumps(obj)+'\n')

    def agy(self, sid, n, sec, body, type_='PLANNER_RESPONSE', model='g'):
        rec = dict(type=type_, step_index=n, content=body, created_at=at(sec))
        if type_ == 'PLANNER_RESPONSE':
            rec['model'] = model
        self.write(f'agy/brain/{sid}/.system_generated/logs/transcript.jsonl', rec)

    def codex(self, sid, sec, body, type_='AgentMessage', thread=None, model='m'):
        path = f'.codex/sessions/2026/12/24/rollout-x-{sid}.jsonl'
        if not (self.home/path).exists():
            self.write(path, dict(type='session_meta', payload=dict(id=sid)))
            self.write(path, dict(type='turn_context', payload=dict(model=model)))
        self.n += 1
        part_type = 'text' if type_ == 'UserMessage' else 'Text'
        item = dict(type=type_, id=str(self.n), content=[dict(type=part_type, text=body)])
        self.write(path, dict(type='event_msg', timestamp=at(sec),
                              payload=dict(type='item_completed', thread_id=thread or sid, item=item)))

    def claude(self, sid, sec, type_='assistant', **kw):
        self.n += 1
        self.write(f'.claude/projects/p/{sid}.jsonl',
                   dict(dict(type=type_, sessionId=sid, uuid=str(self.n), timestamp=at(sec)), **kw))

    def say(self, sid, sec, body):
        self.claude(sid, sec, message=dict(model='m', content=[text(body)]))

    def mcode(self, sid, sec, body, role='assistant', stop='stop', model='MiniMax-M4'):
        self.n += 1
        tok = base64.urlsafe_b64encode(sid.encode()).decode().rstrip('=')
        msg = dict(role=role, content=[text(body)], timestamp=int(ms.timestamp(at(sec)) * 1000))
        if role == 'assistant':
            msg.update(stopReason=stop, model=model)
        self.write(f'.minimax/v2/sessions/2026/12/24/06-07-00-000-session_{tok}/messages.jsonl',
                   dict(message_id=f'msg-{self.n}', turn_id='t1', message=msg))

    def cli(self, cmd, tool, sid, slug='page'):
        with mock.patch('builtins.print'):
            return sync.main([cmd, '--config', str(self.config), '--slug', slug,
                              '--source-tool', tool, '--source-id', sid])

    def tick(self):
        # A new daemon each time: every tick is also a restart.
        cfg = json.loads(self.config.read_text())
        cfg['sync_token'] = 't'
        self.config.write_text(json.dumps(cfg))
        d = sync.MultiSessionSyncDaemon(config_path=self.config, state_dir=self.home/'state',
                                        transport_factory=lambda *a: self.net)
        return d.tick()['page']


class TestPage(Home):
    def test_any_number_of_sources(self):
        self.agy('a', 0, 1, 'agy0')
        self.cli('add', 'agy', 'a')
        self.tick()
        self.codex('c1', 2, 'c1')
        self.say('k1', 3, 'k1')
        self.cli('attach', 'codex', 'c1')
        self.cli('attach', 'claude', 'k1')
        self.net.fail = True
        self.assertEqual(self.tick()['status'], 'transient')
        self.tick()
        self.assertEqual(self.net.texts(), ['agy0', 'c1', 'k1'])
        self.codex('c2', 5, 'c2')
        self.say('k2', 6, 'k2')
        self.agy('b', 0, 7, 'b0')
        self.cli('attach', 'codex', 'c2')
        self.cli('attach', 'claude', 'k2')
        self.cli('attach', 'agy', 'b')
        self.agy('a', 1, 4, 'agy1')
        self.tick()
        self.agy('a', 2, 8, 'agy2')
        self.agy('b', 1, 9, 'b1')
        self.say('k1', 10, 'k1 again')
        self.tick()
        self.tick()
        self.assertEqual(self.net.texts(), ['agy0', 'c1', 'k1', 'agy1', 'c2', 'k2', 'b0', 'agy2', 'b1', 'k1 again'])
        self.assertEqual([self.net.rows[i]['modelName'] for i in (0, 1, 2, 3, 6)],
                         ['g', '研究员 · Codex · m', '研究员 · Claude · m', 'g', '研究员 · agy · g'])
        self.mcode('mvs_1', 11, 'mcode1')
        self.cli('attach', 'mcode', 'mvs_1')
        self.tick()
        self.assertEqual(self.net.texts()[-1], 'mcode1')
        self.assertEqual(self.net.rows[10]['modelName'], '研究员 · mcode · MiniMax-M4')

    def test_attached_user_and_assistant_researcher_labels_and_length_cap(self):
        long_model = 'ultra-long-researcher-model-' + ('x' * 90)
        self.agy('hub', 0, 1, 'real user prompt', type_='USER_INPUT')
        self.agy('hub', 1, 2, 'hub answer', type_='PLANNER_RESPONSE', model='gemini-hub')
        self.cli('add', 'agy', 'hub')
        self.tick()

        self.codex('c1', 3, '# Review Board 评审请求 — demo (Round 01)', type_='UserMessage', model=long_model)
        self.codex('c1', 4, '## 结论: 通过', type_='AgentMessage', model=long_model)
        self.claude('k1', 5, 'user', message=dict(content='claude dispatch'), origin=dict(kind='human'))
        self.say('k1', 6, 'claude reply')
        self.mcode('mvs_r', 7, 'mcode dispatch', role='user')
        self.mcode('mvs_r', 8, 'mcode reply', role='assistant', model='MiniMax-M4')
        self.agy('res1', 0, 9, 'agy researcher dispatch', type_='USER_INPUT')
        self.agy('res1', 1, 10, 'agy researcher reply', type_='PLANNER_RESPONSE', model=long_model)
        self.cli('attach', 'codex', 'c1')
        self.cli('attach', 'claude', 'k1')
        self.cli('attach', 'mcode', 'mvs_r')
        self.cli('attach', 'agy', 'res1')
        self.agy('hub', 2, 11, 'second real user prompt', type_='USER_INPUT')
        self.agy('hub', 3, 12, 'second hub reply', type_='PLANNER_RESPONSE', model='gemini-hub')
        self.tick()

        rows = [self.net.rows[i] for i in sorted(self.net.rows)]
        by_text = {r['contentMd']: (r['kind'], r['modelName']) for r in rows}
        self.assertEqual(by_text['real user prompt'], ('user', ''))
        self.assertEqual(by_text['hub answer'], ('assistant', 'gemini-hub'))
        self.assertEqual(by_text['second real user prompt'], ('user', ''))
        self.assertEqual(by_text['second hub reply'], ('assistant', 'gemini-hub'))
        self.assertEqual(by_text['# Review Board 评审请求 — demo (Round 01)'], ('user', '研究员 · Codex'))
        self.assertTrue(by_text['## 结论: 通过'][1].startswith('研究员 · Codex · ultra-long-'))
        self.assertLessEqual(len(by_text['## 结论: 通过'][1]), 80)
        self.assertEqual(by_text['claude dispatch'], ('user', '研究员 · Claude'))
        self.assertEqual(by_text['claude reply'], ('assistant', '研究员 · Claude · m'))
        self.assertEqual(by_text['mcode dispatch'], ('user', '研究员 · mcode'))
        self.assertEqual(by_text['mcode reply'], ('assistant', '研究员 · mcode · MiniMax-M4'))
        self.assertEqual(by_text['agy researcher dispatch'], ('user', '研究员 · agy'))
        self.assertTrue(by_text['agy researcher reply'][1].startswith('研究员 · agy · ultra-long-'))
        self.assertLessEqual(len(by_text['agy researcher reply'][1]), 80)

    def test_page_without_agy(self):
        self.claude('k', 0, 'user', message=dict(content='owner ask'), origin=dict(kind='human'))
        self.say('k', 1, 'one')
        self.cli('add', 'claude', 'k')
        self.tick()
        self.codex('c', 2, 'attached ask', type_='UserMessage')
        self.codex('c', 3, 'two')
        self.cli('attach', 'codex', 'c')
        self.tick()
        self.assertEqual(self.net.texts(), ['owner ask', 'one', 'attached ask', 'two'])
        self.assertEqual([self.net.rows[i]['modelName'] for i in range(4)],
                         ['', 'Claude · m', '研究员 · Codex', '研究员 · Codex · m'])

    def test_attach_while_native_is_ahead(self):
        self.agy('a', 0, 1, 'agy0')
        self.cli('add', 'agy', 'a')
        self.tick()
        self.agy('a', 1, 5, 'agy1')
        self.say('k', 3, 'k')
        self.cli('attach', 'claude', 'k')
        self.tick()
        self.assertEqual(self.net.texts(), ['agy0', 'k', 'agy1'])

    def test_guards(self):
        self.agy('a', 0, 1, 'agy0')
        self.say('k', 2, 'k')
        self.cli('add', 'agy', 'a')
        self.cli('attach', 'claude', 'k')
        for cmd, tool, sid in (('attach', 'claude', 'k'), ('attach', 'agy', 'a'), ('attach', 'claude', 'none'),
                               ('attach', 'claude', '*'), ('attach', 'other', 'x'), ('add', 'agy', 'a')):
            with self.assertRaises(SystemExit):
                self.cli(cmd, tool, sid)
        self.tick()
        (self.home/'cfg/paired/page/slots.json').unlink()
        self.assertIn('ledger is missing', self.tick()['error'])
        self.assertEqual(self.net.texts(), ['agy0', 'k'])

    def test_pruned_log_keeps_positions(self):
        self.agy('a', 0, 1, 'agy0')
        self.say('k', 2, 'k')
        self.cli('add', 'agy', 'a')
        self.cli('attach', 'claude', 'k')
        self.tick()
        (self.home/'.claude/projects/p/k.jsonl').unlink()
        self.agy('a', 1, 3, 'agy1')
        self.tick()
        self.assertEqual(self.net.texts(), ['agy0', 'k', 'agy1'])

    def test_upgrade_patches_live_labels_and_preserves_pruned_history(self):
        self.agy('hub', 0, 1, 'hub0', model='g')
        self.cli('add', 'agy', 'hub')
        self.tick()

        self.codex('c1', 2, '# Review Board 评审请求 — demo (Round 01)', type_='UserMessage', model='m')
        self.codex('c1', 3, '## 结论: 通过', type_='AgentMessage', model='m')
        self.claude('k1', 4, 'user', message=dict(content='pruned dispatch'), origin=dict(kind='human'))
        self.say('k1', 5, 'pruned reply')
        self.agy('hub', 1, 6, 'hub1', model='g')
        self.cli('attach', 'codex', 'c1')
        self.cli('attach', 'claude', 'k1')
        self.tick()

        # Simulate pre-upgrade server rows & daemon state hashes (legacy labels) plus pruned Claude log
        ledger_path = self.home/'cfg/paired/page/slots.json'
        ledger_before = ledger_path.read_text()
        state_path, _ = sync.session_state_paths(self.home/'state', 'page', 'agy', 'hub')
        state = json.loads(state_path.read_text())
        legacy_models = {
            1: '',           # old attached codex user
            2: 'Codex · m',  # old attached codex assistant
            3: '',           # old attached claude user (will be pruned)
            4: 'Claude · m', # old attached claude assistant (will be pruned)
            5: 'agy · g',    # old native agy > base
        }
        for idx, legacy_model in legacy_models.items():
            row = dict(self.net.rows[idx], modelName=legacy_model)
            self.net.rows[idx] = row
            state['step_hashes'][str(idx)] = sync.compute_step_payload_hash(row)
        state_path.write_text(json.dumps(state))
        (self.home/'.claude/projects/p/k1.jsonl').unlink()

        self.net.patch_count = 0
        self.tick()

        self.assertGreaterEqual(self.net.patch_count, 3)
        self.assertEqual(ledger_path.read_text(), ledger_before)
        self.assertEqual(self.net.texts(), [
            'hub0',
            '# Review Board 评审请求 — demo (Round 01)',
            '## 结论: 通过',
            'pruned dispatch',
            'pruned reply',
            'hub1',
        ])
        # Live local logs automatically refresh to new canonical labels via cursorless patches
        self.assertEqual(self.net.rows[0]['modelName'], 'g')
        self.assertEqual(self.net.rows[1]['modelName'], '研究员 · Codex')
        self.assertEqual(self.net.rows[2]['modelName'], '研究员 · Codex · m')
        self.assertEqual(self.net.rows[5]['modelName'], 'g')
        # Pruned log rows keep their exact online positions & contents untouched (never overwritten)
        self.assertEqual(self.net.rows[3]['modelName'], '')
        self.assertEqual(self.net.rows[4]['modelName'], 'Claude · m')


class TestVisibility(Home):
    def test_codex(self):
        self.codex('c', 1, 'other', thread='different')
        self.codex('c', 1, 'hidden', 'Reasoning')
        self.codex('c', 1, 'hidden', 'CommandExecution')
        self.codex('c', 1, 'hi /Users/test/test')
        self.assertEqual([r['contentMd'] for r in ms.CodexSource('c').read().values()], ['hi [本地路径]'])

    def test_partial_line(self):
        self.say('k', 1, 'one')
        p = self.home/'.claude/projects/p/k.jsonl'
        whole = p.read_text()
        p.write_text(whole[:-5])
        source = ms.ClaudeSource('k')
        self.assertFalse(source.read())
        p.write_text(whole)
        self.assertEqual(len(source.read()), 1)

    def test_claude(self):
        human = dict(origin=dict(kind='human'))
        said = lambda *parts, **kw: dict(message=dict(content=list(parts), **kw))
        hidden = text('hidden')
        c = self.claude
        c('k', 1, 'user', message=dict(content='ask /Users/me/x <system-reminder>hidden</system-reminder>'), **human)
        c('k', 2, **said(dict(type='thinking', thinking='hidden'), model='m'))
        c('k', 3, **said(text('reply'), model='m'))
        c('k', 4, **said(dict(type='tool_use', input='hidden'), model='m'))
        c('k', 5, 'user', **said(dict(type='tool_result', content='hidden')))
        c('k', 6, 'user', isMeta=True, **said(hidden), **human)
        c('k', 7, 'user', **said(text('<command-name>hidden')))
        c('k', 8, 'user', isCompactSummary=True, **said(hidden), **human)
        c('k', 9, isSidechain=True, **said(hidden, model='m'))
        c('k', 10, 'attachment', attachment=dict(type='queued_command', prompt='hidden',
                                                 origin=dict(kind='task-notification')))
        c('k', 11, 'attachment', attachment=dict(type='queued_command', prompt='interject', source_uuid='q', **human))
        c('k', 12, 'api-request-blob', **said(hidden))
        c('k', 13, **said(hidden, model='<synthetic>'))
        rows = list(ms.ClaudeSource('k').read().values())
        self.assertEqual([(r['kind'], r['contentMd'], r['modelName']) for r in rows],
                         [('user', 'ask [本地路径]', ''), ('assistant', 'reply', 'Claude · m'), ('user', 'interject', '')])

    def test_mcode(self):
        self.mcode('mvs_t', 1, 'PTC is enabled for this turn. Use run_code.\n\n<system-reminder>sys</system-reminder>\nhi /Users/me/p', role='user')
        self.mcode('mvs_t', 2, 'tool step', role='assistant', stop='toolUse')
        self.mcode('mvs_t', 3, 'final answer', role='assistant', stop='stop', model='MiniMax-M4')
        rows = list(ms.McodeSource('mvs_t').read().values())
        self.assertEqual([(r['kind'], r['contentMd'], r['modelName']) for r in rows],
                         [('user', 'hi [本地路径]', ''), ('assistant', 'final answer', 'mcode · MiniMax-M4')])


class TestMerge(unittest.TestCase):
    def test_rows_online_never_move(self):
        book = dict(base=2, high=2, slots=[])
        native = {n: step(n, n) for n in (0, 2, 3, 5)}
        rows = dict(x=step(0, 4), y=step(1, 6))
        first = ms.merge(book, native, rows)
        self.assertEqual(sorted(first), [0, 2, 3, 4, 6, 7])
        self.assertEqual(first[2], native[2])
        native[4], native[6] = step(4, 4), step(6, 7)
        # An older session attached later goes to the end, in its own order.
        rows.update(old2=step(9, 2), old1=step(9, 1))
        later = ms.merge(json.loads(json.dumps(book)), native, rows)
        self.assertTrue(all(later[i] == v for i, v in first.items()))
        self.assertEqual(sorted(later), [0, 2, 3, 4, 5, 6, 7, 8, 9, 10])


if __name__ == '__main__':
    unittest.main()
