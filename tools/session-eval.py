#!/usr/bin/env python3
"""Small session replay metrics for the Lite policy.

Usage:
  python tools/session-eval.py <session.v4.jsonl.zstd> [...]
Writes a Markdown summary to stdout. Requires `zstandard` (bundled runtime has it).
"""
import collections
import datetime
import io
import json
import re
import sys

import zstandard


def text_of(content):
    return ''.join(x.get('text', '') for x in content or [] if isinstance(x, dict) and x.get('type') == 'text')


def msg_text(e):
    data = e.get('data', {})
    if 'content' in data:
        return text_of(data.get('content'))
    if 'message' in data:
        return text_of(data['message'].get('content'))
    return ''


def ts(ms):
    try:
        return datetime.datetime.fromtimestamp(ms / 1000).strftime('%H:%M:%S')
    except Exception:
        return '?'


def load(path):
    dctx = zstandard.ZstdDecompressor()
    events = []
    with open(path, 'rb') as f, dctx.stream_reader(f) as r:
        for line in io.TextIOWrapper(r, encoding='utf-8'):
            line = line.strip()
            if not line:
                continue
            try:
                events.append(json.loads(line))
            except Exception:
                pass
    return events


def evaluate(path):
    events = load(path)
    tools = []
    user = []
    preset = None
    model = None
    answers = []
    blocked = []
    dynamic = []
    ocr = []
    compactions = 0
    for e in events:
        t = e.get('type')
        d = e.get('data', {})
        if t == 'agent-preset/selected':
            preset = d.get('agentPreset', preset)
        elif t == 'model/selection':
            model = d
        elif t == 'user/message' and d.get('source', {}).get('kind') == 'user':
            user.append((e.get('seq'), msg_text(e)))
        elif t == 'tool/call':
            name = d.get('name')
            args = d.get('arguments', '')
            tools.append((e.get('seq'), name, args))
            low = (name + ' ' + args).lower()
            if name == 'dfir_emulate' or any(k in low for k in ('bootmagix', 'qemu')):
                dynamic.append((e.get('seq'), name, args[:250]))
            if any(k in low for k in ('read_image', 'dfir_media', 'ocr', 'tesseract', '截图', '图片')):
                ocr.append((e.get('seq'), name, args[:250]))
            if name == 'dfir_answer':
                try:
                    a = json.loads(args)
                except Exception:
                    a = {}
                answers.append((e.get('seq'), a))
                if a.get('status') in ('blocked', 'not_determinable'):
                    blocked.append((e.get('seq'), a.get('questionId'), a.get('unblockCondition', '')))
        elif t == 'compaction/summary':
            compactions += 1
    counts = collections.Counter(x[1] for x in tools)
    first_answer = answers[0][0] if answers else None
    first_block = blocked[0][0] if blocked else None
    first_dynamic = dynamic[0][0] if dynamic else None
    # A coarse evidence-first signal: answers after the first evidence-producing tool.
    evidence_names = {'dfir_open', 'dfir_search', 'dfir_mount', 'dfir_pcap', 'dfir_memory', 'dfir_sqlite',
                      'dfir_timeline', 'ops_bash', 'pwsh', 'read', 'grep', 'dfir_media', 'dfir_app'}
    first_evidence = next((s for s, n, _ in tools if n in evidence_names), None)
    before_evidence = [s for s, _ in answers if first_evidence is not None and s < first_evidence]
    return {
        'path': path,
        'events': len(events),
        'preset': preset,
        'model': model,
        'users': [{'seq': s, 'text': t[:400]} for s, t in user],
        'tool_count': len(tools),
        'tool_counts': dict(counts),
        'answers': len(answers),
        'blocked': len(blocked),
        'first_answer_seq': first_answer,
        'first_blocked_seq': first_block,
        'first_dynamic_seq': first_dynamic,
        'first_evidence_seq': first_evidence,
        'answers_before_evidence': before_evidence,
        'blocked_before_dynamic': bool(first_block and (first_dynamic is None or first_block < first_dynamic)),
        'blocked_items': blocked,
        'dynamic_items': dynamic[:12],
        'ocr_items': ocr[:12],
        'compactions': compactions,
    }


def main(paths):
    for path in paths:
        r = evaluate(path)
        print(f"## {path.split('session-')[-1][:8]}")
        print(f"- events={r['events']} preset={r['preset']} model={r['model']} tools={r['tool_count']} answers={r['answers']} blocked={r['blocked']}")
        print(f"- first_evidence={r['first_evidence_seq']} first_answer={r['first_answer_seq']} answers_before_evidence={r['answers_before_evidence']}")
        print(f"- first_blocked={r['first_blocked_seq']} first_dynamic={r['first_dynamic_seq']} blocked_before_dynamic={r['blocked_before_dynamic']}")
        print(f"- ocr_calls={len(r['ocr_items'])} compactions={r['compactions']}")
        print(f"- tool_counts={json.dumps(r['tool_counts'], ensure_ascii=False)}")
        print(f"- users={json.dumps(r['users'], ensure_ascii=False)}")
        print()
    print('```json')
    print(json.dumps([evaluate(p) for p in paths], ensure_ascii=False, indent=2))
    print('```')


if __name__ == '__main__':
    main(sys.argv[1:])
