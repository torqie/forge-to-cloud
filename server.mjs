import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMigration, loadConfig } from './migration.mjs';
import { cloudClient, createProvisioner, loadCloudConfig } from './cloud.mjs';

export async function makeServer(engine, {cloud=false}={}) {
  const token = randomBytes(32).toString('hex');
  const asset = (name) => readFile(new URL('./public/'+name,import.meta.url),'utf8');
  const [page,css,js] = await Promise.all([cloud?'cloud.html':'index.html','style.css',cloud?'cloud.js':'app.js'].map(asset));
  return createServer(async (req,res) => {
    const send = (code,type,body) => {
      res.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
        'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
      res.end(body);
    };
    const json = (code,value) => send(code,'application/json; charset=utf-8',JSON.stringify(value));
    const host = '127.0.0.1:'+res.socket.localPort;
    if (req.headers.host!==host) return json(403,{error:'Use the exact loopback URL printed in the terminal.'});
    if (req.method==='GET') {
      if (req.url==='/') return send(200,'text/html; charset=utf-8',page.replace('__TOKEN__',token));
      if (req.url==='/style.css') return send(200,'text/css; charset=utf-8',css);
      if (req.url==='/app.js') return send(200,'text/javascript; charset=utf-8',js);
    }
    if (req.method==='POST' && req.url==='/operation') {
      if (req.headers.origin!=='http://'+host || req.headers['x-migration-token']!==token
        || req.headers['content-type']!=='application/json') return json(403,{error:'Invalid local request.'});
      try {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length>2048) return json(413,{error:'Request too large.'});
        }
        const {action,confirmation} = JSON.parse(body);
        const result = action==='plan' ? {} : await engine.execute(action,confirmation);
        return json(200,{...result,plan:engine.plan()});
      } catch(error) {
        return json(400,{error:error.message,plan:engine.plan()});
      }
    }
    return json(404,{error:'Not found.'});
  });
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const cloud = process.argv[2]==='--provision';
    const path=resolve(cloud ? process.argv[3]??'cloud.provision.json' : process.argv[2]??'migration.json');
    const engine=cloud ? createProvisioner(await loadCloudConfig(path),cloudClient(process.env.LARAVEL_CLOUD_API_TOKEN),path+'.provision-state.json') : createMigration(await loadConfig(path));
    const server=await makeServer(engine,{cloud});
    server.listen(0,'127.0.0.1',()=>console.log('Open http://127.0.0.1:'+server.address().port+' in your browser. Ctrl+C stops the local server.'));
  } catch(error) {
    console.error(error instanceof SyntaxError?'The migration settings are not valid JSON.':error.message);
    process.exitCode = 1;
  }
}
