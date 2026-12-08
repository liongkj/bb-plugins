import {afterEach,beforeEach,expect,it} from 'vitest';
import {execFile} from 'node:child_process';
import {mkdtemp,mkdir,rm,writeFile,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {nativeLoginClientId,readNativeAgyConfig,scanNativeAgyBinary} from './agy-oauth-login.js';

const RIGHT_ID='111111111111-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.apps.googleusercontent.com';
const OTHER_ID='222222222222-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.apps.googleusercontent.com';
const RIGHT_SECRET='GOCSPX-'+'r'.repeat(28);
const OTHER_SECRET='GOCSPX-'+'o'.repeat(28);
let root:string;
beforeEach(async()=>{root=await mkdtemp(path.join(tmpdir(),'agy-native-'));});
afterEach(async()=>{await rm(root,{recursive:true,force:true});});

/** Behaves like Google's token endpoint for a dummy code: invalid_grant only when ID and secret match. */
function tokenEndpoint(calls:string[]=[]):typeof fetch {
  return (async(_url:unknown,init?:RequestInit)=>{
    const body=new URLSearchParams(String(init?.body));
    calls.push(`${body.get('client_id')}|${body.get('client_secret')}`);
    // Like the real agy binary, every embedded client has a valid secret.
    const ok=(body.get('client_id')===RIGHT_ID&&body.get('client_secret')===RIGHT_SECRET)||(body.get('client_id')===OTHER_ID&&body.get('client_secret')===OTHER_SECRET);
    return new Response(JSON.stringify({error:ok?'invalid_grant':'invalid_client'}),{status:ok?400:401});
  }) as typeof fetch;
}
async function binary(content:Buffer,mode=0o755):Promise<string> {
  const file=path.join(root,'agy');await writeFile(file,content);await chmod(file,mode);return file;
}
/** Executable stand-in for agy: holds packed Go strings and prints the login URL like `agy acp --login`. */
async function fakeAgy(loginId=RIGHT_ID,mode=0o755):Promise<string> {
  const script=`#!/bin/sh\n# ${goStrings().toString('latin1').replace(/[^\x20-\x7e]/g,'.')}\n[ "$1 $2" = "acp --login" ] || exit 2\necho "Open this link in a browser to log in with Google:"\necho "  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=${loginId}&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback"\nsleep 30\n`;
  return binary(Buffer.from(script),mode);
}
function goStrings():Buffer {
  // Go packs string constants back to back with no separators.
  return Buffer.concat([Buffer.from([0x7f,0x45,0x4c,0x46,0,1,2]),Buffer.from(`fooGOCSPX-${'o'.repeat(28)}https://cloudcode-pa.googleapis.com`),Buffer.alloc(64),Buffer.from(`bar${OTHER_ID}[AuthProvider]x${RIGHT_SECRET}name in Mcp..${RIGHT_ID}%w: remote`)]);
}

it('collects client IDs and secrets packed between Go string constants',async()=>{
  const found=await scanNativeAgyBinary(await binary(goStrings()));
  expect(found.clientIds.sort()).toEqual([RIGHT_ID,OTHER_ID].sort());
  expect(found.clientSecrets.sort()).toEqual([RIGHT_SECRET,OTHER_SECRET].sort());
});

it('finds a value that crosses a read chunk boundary',async()=>{
  const pad=Buffer.alloc(4*1024*1024-40,0x2e);
  const found=await scanNativeAgyBinary(await binary(Buffer.concat([pad,Buffer.from(RIGHT_ID+RIGHT_SECRET)])));
  expect(found).toEqual({clientIds:[RIGHT_ID],clientSecrets:[RIGHT_SECRET]});
});

it('reads the client ID agy prints for login and pairs it with the secret Google accepts',async()=>{
  const file=await fakeAgy();const calls:string[]=[];
  const config=await readNativeAgyConfig({archiveRoot:path.join(root,'missing'),binaries:[file],fetch:tokenEndpoint(calls)});
  // OTHER_ID also has a valid secret, but agy logs in with RIGHT_ID.
  expect(config.clientId).toBe(RIGHT_ID);
  expect(config.clientSecret).toBe(RIGHT_SECRET);
  expect(config.scopes).toContain('https://www.googleapis.com/auth/cloud-platform');
  expect(calls.every(call=>call.startsWith(RIGHT_ID))).toBe(true);
  // A second login reuses the result while the binary is unchanged.
  const before=calls.length;
  await readNativeAgyConfig({archiveRoot:path.join(root,'missing'),binaries:[file],fetch:tokenEndpoint(calls)});
  expect(calls.length).toBe(before);
});

it('stops agy after it prints the login URL',async()=>{
  const started=Date.now();
  expect(await nativeLoginClientId(await fakeAgy(OTHER_ID))).toBe(OTHER_ID);
  expect(Date.now()-started).toBeLessThan(10000);
});

it('fails when agy exits without a login URL',async()=>{
  const file=await binary(Buffer.from('#!/bin/sh\necho no url\n'));
  await expect(nativeLoginClientId(file)).rejects.toThrow('Native login exited without a URL');
});

it('refuses a binary that other users can write',async()=>{
  const file=await fakeAgy(RIGHT_ID,0o777);
  await expect(scanNativeAgyBinary(file)).rejects.toThrow('Untrusted native binary');
  await expect(readNativeAgyConfig({archiveRoot:path.join(root,'missing'),binaries:[file],fetch:tokenEndpoint()})).rejects.toThrow('Install the Antigravity CLI (agy)');
});

it('fails with install guidance when the login client is not embedded in the binary',async()=>{
  const file=await fakeAgy('333333333333-cccccccccccccccccccccccccccccccc.apps.googleusercontent.com');
  await expect(readNativeAgyConfig({archiveRoot:path.join(root,'missing'),binaries:[file],fetch:tokenEndpoint()})).rejects.toThrow('Install the Antigravity CLI (agy)');
});

it('reads a legacy ACP archive of any version before scanning the binary',async()=>{
  const archiveRoot=path.join(root,'antigravity-acp');
  await mkdir(path.join(archiveRoot,'1.6.0'),{recursive:true});
  const script=`import zipfile,sys
with zipfile.ZipFile(sys.argv[1],'w') as z: z.writestr('google3/cloud/developer_experience/antigravity_extensions/acp_server/ccpa_connection/oauth_manager.py',"_DEFAULT_CLIENT_ID='${RIGHT_ID}'\\n_DEFAULT_CLIENT_SECRET='legacy-secret'\\n_DEFAULT_SCOPES=['openid']\\n")`;
  const archive=path.join(archiveRoot,'1.6.0','agy_acp_server.par');
  await promisify(execFile)('python3',['-c',script,archive]);await chmod(archive,0o600);
  const calls:string[]=[];
  const config=await readNativeAgyConfig({archiveRoot,binaries:[],fetch:tokenEndpoint(calls)});
  expect(config).toEqual({clientId:RIGHT_ID,clientSecret:'legacy-secret',scopes:['openid']});
  expect(calls).toEqual([]);
});
