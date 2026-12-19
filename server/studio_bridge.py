#!/usr/bin/env python3
"""Private, signed data-management bridge for the existing Hydro judge.
Only fixed import operations; never executes uploaded source outside Hydro.
Bind to loopback behind the existing HTTPS reverse proxy.
"""
import hashlib
import hmac
import io
import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.parse import urlsplit

MAX_FILE = 32 * 1024 * 1024
MAX_TOTAL = 128 * 1024 * 1024
MAX_FILES = 400
ID = re.compile(r'^[a-f0-9]{32}$')
PID = re.compile(r'^BST[A-F0-9]{32}R[1-9][0-9]{0,9}$')
FILE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.(in|out|ans)$', re.I)
SECRET = None
ROOT = None
HYDRO = None
DOMAIN = None
LOCAL_URL = None
TOKEN = None
LOCK = threading.RLock()
IMPORT_SLOT = threading.BoundedSemaphore(1)

class Failure(Exception):
    def __init__(self, text, status=400):
        super().__init__(text)
        self.status = status

def require(ok, text, status=400):
    if not ok:
        raise Failure(text, status)

def atomic_write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, path)
        finally:
            if os.path.exists(f.name):
                os.unlink(f.name)

def write_json(path, value):
    atomic_write(path, json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode())

def read_json(path, default):
    return json.loads(path.read_text()) if path.exists() else default

def state(id):
    require(ID.fullmatch(id), '无效题目编号')
    return ROOT / id

def manifest(id):
    data = read_json(state(id) / 'manifest.json', {})
    # Sorted serialization is stable across restarts and uploads.
    digest = hashlib.sha256(json.dumps(data, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    return {'hash': digest, 'files': [{'name': n, 'size': data[n]['size']} for n in sorted(data)]}

def read_file(id, name):
    require(FILE.fullmatch(name), '文件名称无效')
    data = read_json(state(id) / 'manifest.json', {})
    require(name in data, '文件不存在', 404)
    require(data[name]['size'] <= 1024*1024, '大于 1 MiB 的文件请通过重新上传来替换', 413)
    path = state(id) / 'blobs' / data[name]['digest']
    try:
        return {'text': path.read_bytes().decode('utf-8')}
    except UnicodeDecodeError:
        raise Failure('这个文件不是 UTF-8 文本，请重新上传。')

def import_files(id, name, raw):
    require(FILE.fullmatch(name) or name == 'test.zip', '仅支持输入、输出及 ZIP 文件')
    folder = state(id)
    existing = read_json(folder / 'manifest.json', {})
    new = dict(existing)
    pending = {}
    def add(n, data):
        require(FILE.fullmatch(n), 'ZIP 含有无效数据文件名')
        require(n not in pending, 'ZIP 中存在重复文件名')
        require(len(data) <= MAX_FILE, '单个文件超过 32 MiB', 413)
        digest = hashlib.sha256(data).hexdigest()
        pending[n] = data
        new[n] = {'digest': digest, 'size': len(data)}
    if name == 'test.zip':
        try:
            with zipfile.ZipFile(io.BytesIO(raw)) as z:
                entries = z.infolist()
                require(len(entries) <= MAX_FILES + 20, 'ZIP 中的文件过多', 413)
                total = 0
                for entry in entries:
                    n = entry.filename
                    parts = n.replace('\\', '/').split('/')
                    require(not n.startswith(('/', '\\')) and '..' not in parts and not re.match(r'^[A-Za-z]:', n), '拒绝不安全的 ZIP 路径')
                    require(not stat.S_ISLNK(entry.external_attr >> 16), 'ZIP 不得包含符号链接')
                    if entry.is_dir(): continue
                    base = parts[-1]
                    if base in ('config.yml', 'config.yaml', 'problem.yaml', 'problem_zh.md', 'problem.md'): continue
                    require(FILE.fullmatch(base), 'ZIP 含有不支持的文件：' + base[:100])
                    total += entry.file_size
                    require(entry.file_size <= MAX_FILE and total <= MAX_TOTAL, '解包后数据大小超过限制', 413)
                    with z.open(entry) as f:
                        data = f.read(MAX_FILE + 1)
                    require(len(data) == entry.file_size, 'ZIP 文件大小校验失败')
                    add(base,data)
        except (zipfile.BadZipFile, RuntimeError, NotImplementedError, EOFError):
            raise Failure('ZIP 损坏、加密或压缩格式不支持。')
        require(pending, 'ZIP 中没有有效测试数据')
        # A whole ZIP replaces the file set, preventing stale points from earlier uploads.
        new = {k: new[k] for k in pending}
    else:
        add(name,raw)
    require(len(new) <= MAX_FILES and sum(x['size'] for x in new.values()) <= MAX_TOTAL, '每题最多 400 个文件、128 MiB', 413)
    require(shutil.disk_usage(ROOT).free > sum(len(x) for x in pending.values()) + MAX_TOTAL, '评测服务器磁盘不足', 507)
    for n, data in pending.items():
        path = folder / 'blobs' / new[n]['digest']
        if not path.exists():
            atomic_write(path, data)
    write_json(folder / 'manifest.json', new)
    # Remove only data blobs no longer referenced by the staging set. Imported Hydro data is immutable.
    live = {v['digest'] for v in new.values()}
    for blob in (folder/'blobs').iterdir():
        if blob.name not in live and re.fullmatch(r'[0-9a-f]{64}', blob.name):
            blob.unlink()
    return manifest(id)

def validate_problem(id, pid, data):
    require(PID.fullmatch(pid) and pid.startswith('BST'+id.upper()+'R'), '评测编号无效')
    require(isinstance(data, dict), '配置错误')
    require(isinstance(data.get('title'), str) and 0 < len(data['title']) <= 120, '题目名称错误')
    require(isinstance(data.get('statement'), str) and 0 < len(data['statement']) <= 50000, '题面错误')
    require(type(data.get('time')) is int and 50 <= data['time'] <= 30000, '时限错误')
    require(type(data.get('memory')) is int and 16 <= data['memory'] <= 1024, '内存限制错误')
    require(data.get('hash') == manifest(id)['hash'], '数据版本发生变化，请重新同步', 409)
    files = read_json(state(id)/'manifest.json', {})
    cases=data.get('cases')
    require(isinstance(cases,list) and 1 <= len(cases) <= 200, '测试点数量错误')
    used=set(); total=0; groups={}
    for i,c in enumerate(cases):
        require(isinstance(c,dict), '测试点错误')
        inp,out=c.get('input'),c.get('output')
        require(isinstance(inp,str) and FILE.fullmatch(inp) and inp.lower().endswith('.in') and isinstance(out,str) and FILE.fullmatch(out) and out.lower().endswith(('.out','.ans')), '测试点文件名错误')
        require(inp in files and out in files and inp not in used and out not in used, '测试点文件不存在或重复')
        require(type(c.get('score')) is int and 0 <= c['score'] <= 100 and type(c.get('group')) is int and 0 <= c['group'] <= 200, '分数或组编号错误')
        used.update((inp,out));total+=c['score']
        group=('g',c['group']) if c['group'] else ('i',i)
        sub=groups.setdefault(group,{'id':len(groups)+1,'type':'min','score':0,'cases':[]})
        sub['score']+=c['score']
        sub['cases'].append({'input':inp,'output':out})
    require(total == 100, '测试点分数之和必须为 100')
    return files, used, {'time':str(data['time'])+'ms','memory':str(data['memory'])+'m','subtasks':list(groups.values())}

def build_archive(id, pid, data, archive):
    files, used, config=validate_problem(id,pid,data)
    # JSON is a YAML-compatible subset; no user supplied YAML is ever parsed.
    with zipfile.ZipFile(archive,'w',zipfile.ZIP_DEFLATED,compresslevel=3) as z:
        prefix=pid+'/'
        z.writestr(prefix+'problem.yaml',json.dumps({'pid':pid,'title':data['title'],'owner':2,'hidden':True,'tag':[]},ensure_ascii=False))
        z.writestr(prefix+'problem_zh.md',data['statement'])
        z.writestr(prefix+'testdata/config.yaml',json.dumps(config))
        for name in sorted(used):
            z.write(state(id)/'blobs'/files[name]['digest'],prefix+'testdata/'+name)

def hydro_exists(pid):
    # Verify the hidden imported problem is discoverable to the existing service account.
    url=LOCAL_URL.rstrip('/')+'/'+(('d/'+DOMAIN+'/') if DOMAIN != 'system' else '')+'p/'+pid
    try:
        with urlopen(Request(url,headers={'Accept':'application/json','Authorization':'Bearer '+TOKEN}),timeout=8) as r:
            data=json.load(r)
        pdoc=data.get('pdoc')
        return isinstance(pdoc,dict) and pdoc.get('pid')==pid and pdoc.get('hidden') is True
    except Exception:
        return False

def job_status(id,pid):
    require(PID.fullmatch(pid) and pid.startswith('BST'+id.upper()+'R'),'评测编号无效')
    job=read_json(state(id)/'jobs'/(pid+'.json'),{'state':'none'})
    if job.get('state')=='importing' and time.time()-job.get('started',0)>600:
        return {'state':'failed','error':'导入超时，请联系站主检查评测服务。'}
    return {key:job[key] for key in ('state','error') if key in job}

def do_import(id,pid,archive,job):
    try:
        # Fixed argv; never interpret uploaded filenames as shell commands.
        out=subprocess.run([HYDRO,'cli','problem','import',DOMAIN,str(archive),json.dumps({'operator':2,'hidden':True})],stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=480,check=False)
        atomic_write(job.with_suffix('.log'),out.stdout[-65536:])
        if out.returncode!=0 or not hydro_exists(pid):
            write_json(job,{'state':'failed','error':'Hydro 导入未通过隐藏题目校验。请站主检查服务日志。'})
        else:
            write_json(job,{'state':'ready'})
    except Exception:
        write_json(job,{'state':'failed','error':'Hydro 导入失败或超时，请联系站主。'})
    finally:
        archive.unlink(missing_ok=True)
        IMPORT_SLOT.release()

def prepare(id,pid,data):
    folder=state(id)
    job=folder/'jobs'/(pid+'.json')
    status=job_status(id,pid)
    if status['state'] in ('ready','importing'):
        return status
    validate_problem(id,pid,data)
    # Do not reuse potentially partially imported problem IDs.
    if status['state']=='failed' or hydro_exists(pid):
        raise Failure('这个版本已尝试导入，请重新保存题目以产生新版本。',409)
    require(IMPORT_SLOT.acquire(blocking=False),'另一道题正在导入，请稍后重试。',429)
    archive=folder/'jobs'/(pid+'.zip')
    try:
        archive.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
        build_archive(id,pid,data,archive)
        write_json(job,{'state':'importing','started':time.time()})
        threading.Thread(target=do_import,args=(id,pid,archive,job),daemon=True).start()
    except Exception:
        IMPORT_SLOT.release()
        raise
    return {'state':'importing'}

class Handler(BaseHTTPRequestHandler):
    protocol_version='HTTP/1.0'
    def setup(self):
        super().setup()
        self.connection.settimeout(35)
    def log_message(self, fmt, *args):
        # URLs contain only opaque draft and file identifiers; never log signatures or data.
        super().log_message(fmt,*args)
    def json(self, data, status=200):
        body=json.dumps(data,ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type','application/json; charset=utf-8')
        self.send_header('Cache-Control','no-store')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def handle_request(self):
        try:
            path=urlsplit(self.path)
            require(not path.query and not path.fragment,'无效路径',404)
            match=re.fullmatch(r'/studio/v1/([a-f0-9]{32})/(files|file|upload|prepare|status)(?:/([A-Za-z0-9_.-]+))?',path.path)
            require(match,'页面不存在',404)
            ident,action,name=match.groups()
            size=int(self.headers.get('Content-Length','0'))
            require(0<=size<=MAX_FILE,'文件过大',413)
            ts=self.headers.get('X-Studio-Time','')
            sig=self.headers.get('X-Studio-Signature','')
            require(re.fullmatch(r'\d{10}',ts) and abs(time.time()-int(ts))<=90 and re.fullmatch(r'[0-9a-f]{64}',sig),'未授权',401)
            digest=self.headers.get('X-Studio-Content-SHA256','')
            require(re.fullmatch(r'[a-f0-9]{64}',digest),'未授权',401)
            signed='\n'.join((self.command,path.path,ts,digest)).encode()
            require(hmac.compare_digest(sig,hmac.new(SECRET,signed,hashlib.sha256).hexdigest()),'未授权',401)
            raw=self.rfile.read(size)
            require(len(raw)==size and hmac.compare_digest(hashlib.sha256(raw).hexdigest(),digest),'请求内容校验失败',401)
            with LOCK:
                if self.command=='GET' and action=='files' and name is None: result=manifest(ident)
                elif self.command=='GET' and action=='file' and name: result=read_file(ident,name)
                elif self.command=='GET' and action=='status' and name: result=job_status(ident,name)
                elif self.command=='POST' and action=='upload' and name: result=import_files(ident,name,raw)
                elif self.command=='POST' and action=='prepare' and name:
                    require(size<=400000,'题目配置过大',413)
                    result=prepare(ident,name,json.loads(raw))
                else: raise Failure('不支持此操作',405)
            self.json(result)
        except Failure as e:
            self.json({'error':str(e)},e.status)
        except (ValueError,TypeError):
            self.json({'error':'数据格式错误'},400)
        except Exception as e:
            print(type(e).__name__,flush=True)
            self.json({'error':'题目管理服务发生内部错误'},500)
    do_GET=handle_request
    do_POST=handle_request

def main():
    global SECRET,ROOT,HYDRO,DOMAIN,LOCAL_URL,TOKEN
    os.umask(0o077)
    SECRET=bytes.fromhex(os.environ['HYDRO_RECEIPT_KEY'])
    require(len(SECRET)==32,'密钥长度错误')
    TOKEN=os.environ['HYDRO_TOKEN']
    ROOT=Path(os.environ.get('STUDIO_DATA','/var/lib/blog3-studio'))
    ROOT.mkdir(parents=True,exist_ok=True,mode=0o700)
    HYDRO=os.environ.get('STUDIO_HYDRO_BIN') or shutil.which('hydrooj')
    require(HYDRO and os.path.isabs(HYDRO) and os.path.isfile(HYDRO),'Hydro CLI 未找到')
    DOMAIN=os.environ.get('HYDRO_DOMAIN','system')
    require(re.fullmatch(r'[A-Za-z0-9_-]{1,64}',DOMAIN),'域名错误')
    LOCAL_URL=os.environ.get('STUDIO_HYDRO_LOCAL','http://127.0.0.1:8888')
    require(urlsplit(LOCAL_URL).hostname in ('127.0.0.1','localhost'),'Hydro 上游地址必须是本机')
    ThreadingHTTPServer(('127.0.0.1',int(os.environ.get('STUDIO_PORT','18764'))),Handler).serve_forever()

if __name__=='__main__':
    main()
