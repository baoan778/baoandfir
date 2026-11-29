"""Verify every file in this full bundle; does not run tools or read credentials."""
from pathlib import Path,PurePosixPath
import json,hashlib,sys
root=Path(__file__).resolve().parent
def child(name):
 rel=PurePosixPath(name)
 if rel.is_absolute() or '..' in rel.parts or ':' in name or '\\\\' in name:raise ValueError('Unsafe manifest path')
 p=root.joinpath(*rel.parts);p.resolve().relative_to(root);return p
def read(p,name):
 # 语料已改成单文件 kb/corpus.json.gz，散装 markdown 不再入库，所以杀软误杀
 # 不该再命中清单里的任何文件。这条仍然保留：别的文件也可能被杀软拦读，
 # 而裸 OSError 看起来像路径 bug。翻译成人能看懂的提示。
 try:return p.read_bytes()
 except OSError as e:
  raise ValueError(f'Cannot read {name} ({e.__class__.__name__}: {e.strerror or e})'
   ' — 常见原因：杀毒软件把这个文件判成恶意并隔离/删除了。把本目录加入'
   ' 杀软排除项后从隔离区还原再重试；也可以用 `git checkout -- .` 重新取出。'
   ' （语料本身已打包成 kb/corpus.json.gz，不会再触发反向 shell 速查表的误报。）') from None
def verify():
 m=json.loads((root/'FULL-MANIFEST.json').read_text(encoding='utf-8'));seen=set()
 for x in m['files']:
  if x['path'] in seen:raise ValueError('Duplicate manifest member')
  seen.add(x['path']);p=child(x['path'])
  if not p.is_file():raise ValueError('Missing file: '+x['path']+' — 文件不在磁盘上；若刚从仓库 clone，先确认杀软没有隔离（见上），或用 `git status` 看是否被删。')
  if p.stat().st_size!=x['bytes'] or hashlib.sha256(read(p,x['path'])).hexdigest()!=x['sha256']:raise ValueError('Hash mismatch: '+x['path'])
 return {'version':m['version'],'files':len(seen),'status':'pass','excludes':['profile credentials','case evidence','model weights','commercial binaries']}
if __name__=='__main__':
 if hasattr(sys.stdout,'reconfigure'):sys.stdout.reconfigure(encoding='utf-8')
 try:print(json.dumps(verify(),ensure_ascii=False))
 except ValueError as e:print('verify-full FAILED: '+str(e),file=sys.stderr);sys.exit(1)
