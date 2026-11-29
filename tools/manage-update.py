"""Full-bundle install with a complete previous-tree backup and reversible swap."""
from pathlib import Path,PurePosixPath
from datetime import datetime
import argparse,hashlib,json,os,shutil,subprocess,sys,uuid
ROOT=Path(__file__).resolve().parents[1]
def dsh_home():
 # The host resolves its home from DSH_HOME (see lib/dsh-home.js); assuming
 # ~/.dsh here made the default target point at a directory that does not
 # exist on a machine with DSH_HOME=D:\deepseek, so the tool answered with a
 # bare traceback instead of naming the path it could not find.
 return Path(os.environ.get('DSH_HOME') or (Path.home()/'.dsh'))
def default_target():
 return dsh_home()/'profiles'/os.environ.get('DSH_PROFILE','desktop')/'plugins'/'baoandfir'
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def atomic(p,value):
 p.parent.mkdir(parents=True,exist_ok=True);t=p.with_name(p.name+'.tmp-'+uuid.uuid4().hex)
 with t.open('w',encoding='utf-8') as f:json.dump(value,f,ensure_ascii=False,indent=2);f.flush();os.fsync(f.fileno())
 os.replace(t,p)
def files(root,skip_modules=False):
 for base,dirs,names in os.walk(root,followlinks=False):
  dirs[:]=[d for d in dirs if not (Path(base)/d).is_symlink() and not getattr(Path(base)/d,'is_junction',lambda:False)() and not (skip_modules and Path(base)==root and d=='node_modules')]
  for name in names:
   p=Path(base)/name
   if p.is_symlink():raise ValueError('Unexpected symlink: '+str(p))
   yield p
def safe_child(root,name):
 rel=PurePosixPath(name)
 if rel.is_absolute() or '..' in rel.parts or '\\' in name or ':' in name:raise ValueError('Unsafe payload path')
 p=root.joinpath(*rel.parts);p.resolve().relative_to(root.resolve());return p
def manifest():
 m=json.loads((ROOT/'FULL-MANIFEST.json').read_text(encoding='utf-8'));seen=set()
 for x in m['files']:
  if x['path'] in seen:raise ValueError('Duplicate payload path')
  seen.add(x['path']);p=safe_child(ROOT,x['path'])
  if not p.is_file() or p.stat().st_size!=x['bytes'] or sha(p)!=x['sha256']:raise ValueError('Payload drift: '+x['path'])
 return m
def check_target(target):
 if target.name!='baoandfir' or not target.is_dir() or target.is_symlink() or getattr(target,'is_junction',lambda:False)():raise ValueError('Use the exact real plugin directory baoandfir')
 if json.loads((target/'package.json').read_text(encoding='utf-8')).get('name')!='baoandfir':raise ValueError('Wrong plugin identity')
def checked_move(src,dst,target,record):
 # Resolve every absolute endpoint before any recursive directory move.
 allowed=[target,record/'previous',record/'next',record/'replaced-new']
 src,dst=src.resolve(),dst.resolve()
 if src not in [p.resolve() for p in allowed] or dst not in [p.resolve() for p in allowed]:raise ValueError('Move endpoint outside the explicit update paths')
 if dst.exists():raise ValueError('Refusing to replace an existing directory: '+str(dst))
 os.replace(src,dst)
def main():
 if hasattr(sys.stdout,'reconfigure'):sys.stdout.reconfigure(encoding='utf-8')
 parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('action',choices=['check','install','rollback']);parser.add_argument('--target',type=Path,default=default_target());parser.add_argument('--receipt',type=Path);args=parser.parse_args()
 target=args.target.absolute()
 if not target.is_dir():raise ValueError('Plugin directory not found: '+str(target)+'\nThis tool installs into an existing profile directory. Pass --target, or set DSH_HOME/DSH_PROFILE to the profile that holds baoandfir.\nA profile that links the plugin from a source checkout does not need this tool at all.')
 check_target(target);target=target.resolve();backup_base=target.parent.parent/'data/dfir-lite-updates'
 if args.action=='rollback':
  if not args.receipt:raise ValueError('rollback requires the installation receipt')
  receipt=json.loads(args.receipt.read_text(encoding='utf-8'));record=Path(receipt['record']).resolve();record.relative_to(backup_base.resolve())
  if Path(receipt['target']).resolve()!=target:raise ValueError('Receipt names a different target')
  previous=record/'previous';check_target_name=json.loads((previous/'package.json').read_text(encoding='utf-8'))['name']
  if check_target_name!='baoandfir':raise ValueError('Backup identity mismatch')
  for x in json.loads((record/'before-manifest.json').read_text(encoding='utf-8')):
   p=safe_child(previous,x['path'])
   if not p.is_file() or sha(p)!=x['sha256']:raise ValueError('Previous-tree backup changed: '+x['path'])
  for x in receipt['payload']:
   p=safe_child(target,x['path'])
   if not p.is_file() or sha(p)!=x['sha256']:raise ValueError('Installed file changed; preserve and merge before rollback: '+x['path'])
  checked_move(target,record/'replaced-new',target,record)
  try:checked_move(previous,target,target,record)
  except BaseException:checked_move(record/'replaced-new',target,target,record);raise
  atomic(record/'rollback.json',{'target':str(target),'restored':True,'preservedNewTree':str(record/'replaced-new')});print(json.dumps({'rollback':'pass','target':str(target)},ensure_ascii=False));return
 m=manifest();drift=[x['path'] for x in m['files'] if not safe_child(target,x['path']).is_file() or sha(safe_child(target,x['path']))!=x['sha256']]
 if args.action=='check':print(json.dumps({'payload':'pass','version':m['version'],'target':str(target),'differentOrNewFiles':len(drift)},ensure_ascii=False));return
 if not drift:print(json.dumps({'status':'already-current','target':str(target)},ensure_ascii=False));return
 record=backup_base/(datetime.now().strftime('%Y%m%d-%H%M%S')+'-'+uuid.uuid4().hex[:8]);record.mkdir(parents=True,exist_ok=False);record=record.resolve();prepared=record/'next';prepared.mkdir()
 before=[]
 for p in files(target):before.append({'path':p.relative_to(target).as_posix(),'sha256':sha(p)})
 atomic(record/'before-manifest.json',before)
 for p in files(target,True):
  dest=prepared/p.relative_to(target);dest.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(p,dest)
 for x in m['files']:
  dest=safe_child(prepared,x['path']);dest.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(safe_child(ROOT,x['path']),dest)
 shutil.copy2(ROOT/'FULL-MANIFEST.json',prepared/'FULL-MANIFEST.json')
 for x in m['files']:
  if sha(safe_child(prepared,x['path']))!=x['sha256']:raise ValueError('Prepared payload drift')
 if os.name=='nt':
  junction=prepared/'node_modules/baoandfir'
  result=subprocess.run(['cmd.exe','/c','mklink','/J',str(junction),str(target)],capture_output=True,creationflags=0x08000000)
  if result.returncode:raise ValueError('Could not prepare package self junction')
 before_version=json.loads((target/'package.json').read_text(encoding='utf-8'))['version']
 # Recheck the immutable source tree immediately before publication.
 for x in before:
  if sha(safe_child(target,x['path']))!=x['sha256']:raise ValueError('Live plugin changed while preparing update')
 if {p.relative_to(target).as_posix() for p in files(target)}!={x['path'] for x in before}:raise ValueError('Live plugin files changed while preparing update')
 print('Prepared complete update; preserving old dependency tree',flush=True)
 checked_move(target,record/'previous',target,record)
 try:checked_move(prepared,target,target,record)
 except BaseException:checked_move(record/'previous',target,target,record);raise
 receipt={'target':str(target),'record':str(record),'backup':str(record/'previous'),'oldVersion':before_version,'newVersion':m['version'],'beforeFiles':len(before),'payload':m['files'],'packageManifestSha256':sha(ROOT/'FULL-MANIFEST.json'),'dependenciesReplacedAsWhole':True,'status':'installed','requiresNewDshSession':True}
 atomic(record/'install.json',receipt)
 if args.receipt:atomic(args.receipt,receipt)
 print(json.dumps({k:v for k,v in receipt.items() if k!='payload'},ensure_ascii=False,indent=2))
if __name__=='__main__':
 try:main()
 except ValueError as error:
  print('manage-update: '+str(error),file=sys.stderr);sys.exit(2)
