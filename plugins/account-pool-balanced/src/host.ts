import { inspectInvocation } from '../scripts/agy-invocation.mjs';
import {ensureGrokAcpHome} from './grok-acp-home.js';
import {experimental_defineHostEntry} from '@get-bb/plugin-sdk/host';
import {browserHostContract,createMacBrowserHandlers} from './browser-host.js';
const browser=createMacBrowserHandlers();
export default experimental_defineHostEntry({contract:browserHostContract,handlers:{
 nativeInvocation:async(input,context)=>{context.signal.throwIfAborted();return browserHostContract.nativeInvocation.output.parse(inspectInvocation(input));},
 grokHome:async(_input,context)=>({path:await ensureGrokAcpHome(context.experimental_paths.dataDir)}),
 open:async(input,context)=>{context.signal.throwIfAborted();return browser.open(input,context.signal);},
 list:async(input,context)=>{context.signal.throwIfAborted();return browser.list(input);},
}});
