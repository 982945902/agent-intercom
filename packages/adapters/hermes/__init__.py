"""Hermes Agent plugin. Each joined local conversation owns one Node SDK bridge."""

import hashlib
import json
import subprocess
import threading
from concurrent.futures import Future
from pathlib import Path
from uuid import uuid4

from contextlib import suppress


BRIDGE = Path(__file__).resolve().parents[3] / 'dist/packages/adapters/hermes/bridge.js'


class Conversation:
    def __init__(self, ctx, session_id, session_key):
        self.ctx = ctx
        self.session_id = session_id
        self.key = session_key
        self.lock = threading.Lock()
        self.pending = {}
        self.closed = False
        self.failure = {'code': 'UNAVAILABLE', 'message': 'Intercom bridge closed. Run /intercom again.'}
        profile = hashlib.sha256(str(ctx._manager.home_path).encode()).hexdigest()
        self.proc = subprocess.Popen(
            ['node', str(BRIDGE), profile, session_id, ctx.session_cwd()],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8',
        )
        threading.Thread(target=self._read, daemon=True, name='intercom').start()

    def _write(self, frame):
        with self.lock:
            if not self.closed:
                self.proc.stdin.write(json.dumps(frame, ensure_ascii=False) + '\n')
                self.proc.stdin.flush()

    def _admit(self, text):
        # Classic CLI ignores session_key and targets the current REPL. Never inject into a replacement.
        cli = self.ctx._manager._cli_ref
        if self.closed or (cli is not None and cli.session_id != self.session_id):
            return 'rejected'
        try:
            accepted = self.ctx.inject_message(text, session_key=self.key)
        except Exception:
            return 'delivery_unknown'
        return 'host_accepted' if accepted else 'rejected'

    def _read(self):
        try:
            for line in self.proc.stdout:
                frame = json.loads(line)
                if 'deliveryId' in frame:
                    self._write({'deliveryId': frame['deliveryId'], 'state': self._admit(frame['text'])})
                elif 'id' in frame:
                    with self.lock:
                        future = self.pending.pop(frame['id'], None)
                    if future is not None:
                        future.set_result(frame)
                else:
                    self.failure = frame['error']
        except BrokenPipeError:
            pass  # The bridge exited during an admission.
        finally:
            self.close()
            self.proc.stdout.close()
            self.proc.wait()

    def call(self, name, args):
        request = uuid4().hex
        future = Future()
        with self.lock:
            if self.closed:
                return {'error': self.failure}
            self.pending[request] = future
        try:
            self._write({'id': request, 'name': name, 'args': args})
            return future.result(timeout=610 if name == 'intercom_ask' else 30)
        except BrokenPipeError:
            self.close()
            return {'error': self.failure}
        except TimeoutError:
            return {'error': {'code': 'TIMEOUT', 'message': 'No bridge response. Check history before retrying.'}}
        finally:
            with self.lock:
                abandoned = self.pending.pop(request, None)
            if abandoned:
                with suppress(BrokenPipeError):
                    self._write({'cancel': request})

    def close(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            for future in self.pending.values():
                future.set_result({'error': self.failure})
            self.pending.clear()
            with suppress(BrokenPipeError):
                self.proc.stdin.close()


def register(ctx):
    sessions = {}
    lock = threading.Lock()

    def leave(session_id=None, *, old_session_id=None, **kwargs):
        with lock:
            session = sessions.pop(old_session_id or session_id, None)
        if session:
            session.close()

    def unload():
        for session_id in list(sessions):
            leave(session_id)

    def command(raw_args, *, session_id, session_key, platform, source=None):
        # The gateway's local chat ID survives transcript rotation. The route is only for injection.
        if platform == 'local' and source is not None:
            session_id = source.chat_id
        elif source is not None or platform not in ('cli', 'tui', 'desktop'):
            return 'Run /intercom in a local Hermes session.'
        if not session_id or not session_key or ctx.in_delegated_child(include_subprocesses=True) or ctx.fork_origin():
            return 'Join from a top-level Hermes session.'
        alias = raw_args.strip()
        if alias == 'leave':
            leave(session_id)
            return 'Left Intercom.'
        with lock:
            session = sessions.get(session_id)
            if not session or session.closed or session.key != session_key:
                if session:
                    session.close()
                session = Conversation(ctx, session_id, session_key)
                sessions[session_id] = session
        response = session.call('alias', alias) if alias else session.call('intercom_status', {})
        if 'error' in response:
            return 'Intercom: ' + response['error']['message']
        status = response['result']
        groups = session.call('intercom_groups', {})
        if 'error' in groups:
            return 'Intercom: ' + groups['error']['message']
        names = ', '.join(group['name'] for group in groups['result'])
        return f"Intercom · {status['name']} · {names} · {status['id']}"

    def handler(name):
        def call(args, *, session_id=None, conversation_id=None, **kwargs):
            with lock:
                session = sessions.get(conversation_id or session_id)
            if not session or ctx.in_delegated_child(include_subprocesses=True) or ctx.fork_origin():
                return json.dumps({'error': 'Join from the top-level Hermes session with /intercom [alias].'})
            frame = session.call(name, args)
            return json.dumps(frame.get('result', frame), ensure_ascii=False)
        return call

    schemas = json.loads(subprocess.check_output(['node', str(BRIDGE), '--tools'], timeout=5))
    ctx.register_command('intercom', command, description='Join Intercom, show status, rename or leave', args_hint='[alias|leave]')
    for schema in schemas:
        name = schema['name']
        ctx.register_tool(name=name, toolset='intercom', schema=schema, handler=handler(name),
                          description=schema['description'], default_platforms=('cli', 'tui', 'desktop'))
    # on_session_end fires after every model turn.
    for hook in ('on_session_reset', 'on_session_finalize'):
        ctx.register_hook(hook, leave)
    ctx.on_unload(unload)
