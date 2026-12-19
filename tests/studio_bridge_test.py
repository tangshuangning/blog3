import hashlib
import hmac
import io
import json
import sys
import tempfile
import threading
import time
import unittest
import zipfile
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'server'))
import studio_bridge as b

class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        b.ROOT=Path(self.temp.name)
        b.SECRET=b'z'*32
        self.id='a'*32
        self.pid='BST'+self.id.upper()+'R1'
    def tearDown(self):
        self.temp.cleanup()
    def zip(self,files):
        buffer=io.BytesIO()
        with zipfile.ZipFile(buffer,'w',zipfile.ZIP_DEFLATED) as z:
            for name,data in files.items():z.writestr(name,data)
        return buffer.getvalue()
    def test_upload_and_config(self):
        m=b.import_files(self.id,'test.zip',self.zip({'data/1.in':'1 2\n','data/1.out':'3\n','data/2.in':'3 4\n','data/2.ans':'7\n','config.yml':'ignored'}))
        self.assertEqual(len(m['files']),4)
        self.assertEqual(b.read_file(self.id,'1.in')['text'],'1 2\n')
        d={'title':'A+B','statement':'## Description','time':1000,'memory':256,'hash':m['hash'],'cases':[{'input':'1.in','output':'1.out','score':30,'group':1},{'input':'2.in','output':'2.ans','score':70,'group':1}]}
        f=b.ROOT/'test.zip'
        b.build_archive(self.id,self.pid,d,f)
        with zipfile.ZipFile(f) as z:
            meta=json.loads(z.read(self.pid+'/problem.yaml'))
            config=json.loads(z.read(self.pid+'/testdata/config.yaml'))
            self.assertTrue(meta['hidden'])
            self.assertEqual(config['subtasks'][0]['score'],100)
            self.assertEqual(config['subtasks'][0]['type'],'min')
            self.assertEqual(len(config['subtasks'][0]['cases']),2)
        b.import_files(self.id,'1.in',b'2 2\n')
        with self.assertRaises(b.Failure):b.build_archive(self.id,self.pid,d,f)
        b.import_files(self.id,'test.zip',self.zip({'3.in':'0','3.out':'0'}))
        self.assertEqual([r['name'] for r in b.manifest(self.id)['files']],['3.in','3.out'])
    def test_reject_invalid(self):
        for files in ({'../evil.in':'x'},{'evil.sh':'echo bad'},{'a/1.in':'a','b/1.in':'b'},{'/x.in':'x'}):
            with self.assertRaises(b.Failure):b.import_files(self.id,'test.zip',self.zip(files))
        self.assertEqual(b.manifest(self.id)['files'],[])
    def test_signed_http(self):
        server=b.ThreadingHTTPServer(('127.0.0.1',0),b.Handler)
        thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        base='http://127.0.0.1:'+str(server.server_address[1])
        def request(method,path,raw=b'',signed=True):
            ts=str(int(time.time()))
            digest=hashlib.sha256(raw).hexdigest()
            sig=hmac.new(b.SECRET,'\n'.join((method,path,ts,digest)).encode(),hashlib.sha256).hexdigest()
            headers={'X-Studio-Time':ts,'X-Studio-Content-SHA256':digest,'X-Studio-Signature':sig if signed else '0'*64}
            return json.load(urlopen(Request(base+path,data=raw if method=='POST' else None,method=method,headers=headers)))
        try:
            path='/studio/v1/'+self.id+'/upload/1.in'
            with self.assertRaises(HTTPError) as e:request('POST',path,b'2',False)
            self.assertEqual(e.exception.code,401)
            m=request('POST',path,b'2')
            self.assertEqual(m['files'][0]['name'],'1.in')
            self.assertEqual(request('GET','/studio/v1/'+self.id+'/file/1.in')['text'],'2')
        finally:server.shutdown();server.server_close()
if __name__=='__main__':unittest.main()
