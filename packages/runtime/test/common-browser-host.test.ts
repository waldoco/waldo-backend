import { LLM_ATTACHMENTS_MAX } from '@waldo/contracts';
import { ATTACHED_BYTES_PER_REQUEST } from '../src/channels/opened-files';
import {it,expect} from 'vitest';
import {buildSessionState,TOOL_SPILL_VIEW_MAX_CHARS} from '@waldo/contracts';
import {inMemoryToolOutputStore} from '../src/conversation/tool-output-store';
import {sanitise} from '../src/scribe/sanitiser';
import {dispatchTool,type ToolDispatcherContext} from '../src/tools/dispatcher';
import {readToolOutputHandler} from '../src/tools/read-tool-output';
import {commonBrowserHost,maintainCommonBrowsers,revokeCommonBrowsers,type CommonBrowserGrant} from '../src/channels/common-browser-host';
import {commonBrowserFixture,commonBrowserFixtureLoader} from './fixtures/common-browser-sdk';
import { OWNER_CHAT_RUN } from './helpers/run-facts';
const fixture=()=>{
 commonBrowserFixture.reset();let live=true;const rows=new Map<string,unknown>();
 const storage={kv:{get:(key:string)=>rows.get(key),put:(key:string,value:unknown)=>rows.set(key,structuredClone(value)),list:({prefix}:{prefix:string})=>[...rows].filter(([key])=>key.startsWith(prefix))},transactionSync:<T>(work:()=>T)=>work()} as unknown as DurableObjectStorage;
 const task={taskId:'fixture-task',revision:1,sources:['browser'] as const,ready:true,startRef:'fixture-owner'};
 const grant:CommonBrowserGrant={ref:'fixture-grant',ownerId:'fixture-owner',taskId:task.taskId,expiresAt:Date.now()+60000,allowedOrigins:['https://public-pages.fixture.invalid'],maxScreenshotBytes:1024,lifetimeMs:60000};
 const config={retainInteractions:true as true,binding:{} as never,loadSdk:commonBrowserFixtureLoader,grant:async()=>grant,reserveAllocation:async()=>{},assertGrantCurrent:async()=>{if(!live)throw Error('withdrawn');}};
 const host=()=>commonBrowserHost({storage,config,ownerId:'fixture-owner',source:()=>task,assertCurrent:async()=>{if(!live)throw Error('withdrawn');},deadline:()=>Date.now()+60000,now:Date.now});
 const ctx={authenticatedUserId:'fixture-owner',runTools:OWNER_CHAT_RUN,assertTaskSourceCurrent:async()=>{if(!live)throw Error('withdrawn');}} as never;
 return {host,storage,grant,config,ctx,rows,revoke:()=>{live=false;}};
};
it('retains exact grant/session and guarded documents after host reconstruction with native image bytes only',async()=>{
 const f=fixture();const one=f.host();expect(await one.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'},f.ctx)).toMatchObject({ok:true,source_taint:'external'});
 expect(one.attachments()[0]?.data_base64).toMatch(/^iVBOR/);
 const two=f.host();expect(await two.handler.handle({url:'https://public-pages.fixture.invalid/b',instruction:'Read B.'},f.ctx)).toMatchObject({ok:true,data:{tabs:expect.any(Array)}});
 expect(commonBrowserFixture.allocations).toBe(1);expect(commonBrowserFixture.pages).toHaveLength(1);
 await two.cancel();expect(commonBrowserFixture.pages).toHaveLength(0);expect(commonBrowserFixture.ends).toBe(1);
});
it('an over-limit page image is left out of the model attachments; an explicit screenshot save still refuses it',async()=>{
 const f=fixture();(f.grant as {maxScreenshotBytes:number}).maxScreenshotBytes=8;const host=f.host();
 const read=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.',retain_session:true} as never,f.ctx) as any;
 expect(read).toMatchObject({ok:true,data:{image_omitted:'oversize'}});expect(host.attachments()).toEqual([]);
 const saved=await host.actionHandler.handle({session_handle:read.data.session_handle,url:'https://public-pages.fixture.invalid/a',task:'Save it.',max_actions:1,command:{operation:'screenshot'}} as never,f.ctx) as any;
 expect(saved).toMatchObject({ok:false});expect(saved.error).toContain('image_oversize');
 await host.cancel();
});
it('changed grant and pending allocation refuse replacement allocation',async()=>{
 const f=fixture();await f.host().handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read.'},f.ctx);
 (f.grant as {expiresAt:number}).expiresAt++;
 expect(await f.host().handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read.'},f.ctx)).toMatchObject({ok:false});
 expect(commonBrowserFixture.allocations).toBe(1);
 const row=f.rows.get('common-browser:fixture-task') as any;row.allocation='prepared';f.rows.set('common-browser:fixture-task',row);
 expect(await f.host().handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read.'},f.ctx)).toMatchObject({ok:false});expect(commonBrowserFixture.allocations).toBe(1);
});
it('withdrawn authority denies reads but does not block physical cleanup',async()=>{
 const f=fixture();const host=f.host();await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read.'},f.ctx);f.revoke();
 expect(await host.handler.handle({url:'https://public-pages.fixture.invalid/b',instruction:'Read.'},f.ctx)).toMatchObject({ok:false});
 await host.cancel();expect(commonBrowserFixture.ends).toBe(1);expect(host.attachments()).toHaveLength(0);
});
it('expiry cleanup terminates retained session and records unknown allocation without reallocation',async()=>{
 const f=fixture();await f.host().handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read.'},f.ctx);f.revoke();
 await maintainCommonBrowsers(f.storage,f.config,f.grant.expiresAt+1);expect(commonBrowserFixture.ends).toBe(1);
 const row=f.rows.get('common-browser:fixture-task') as any;expect(row.cleanup).toBe('closed');
 f.rows.set('common-browser:fixture-uncertain',{...row,cleanup:undefined,session:{...row.session,providerSessionId:'pending'}});
 await maintainCommonBrowsers(f.storage,f.config,f.grant.expiresAt+1);
 expect((f.rows.get('common-browser:fixture-uncertain') as any).cleanupFailed).toBe(true);expect(commonBrowserFixture.allocations).toBe(1);
});

it('records exact allocation when authority expires in flight and denies image/replacement after cleanup',async()=>{
 const f=fixture();commonBrowserFixture.onAcquire=f.revoke;const host=f.host();
 expect(await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read.'},f.ctx)).toMatchObject({ok:false});
 const row=f.rows.get('common-browser:fixture-task') as any;
 expect(row).toMatchObject({allocation:'observed',session:{providerSessionId:'fixture-retained-provider'}});
 expect(commonBrowserFixture.ends).toBe(1);expect(host.attachments()).toHaveLength(0);
 expect(await f.host().handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read.'},f.ctx)).toMatchObject({ok:false});expect(commonBrowserFixture.allocations).toBe(1);
});
it('wrong owner and origin are rejected before allocation',async()=>{
 const f=fixture();const host=f.host();
 expect(await host.handler.handle({url:'https://outside.fixture.invalid/a',instruction:'Read.'},f.ctx)).toMatchObject({ok:false});
 expect(await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read.'},{authenticatedUserId:'another-owner'} as never)).toMatchObject({ok:false});
 expect(commonBrowserFixture.allocations).toBe(0);
});

it('stop during provider acquire preserves cleanup fence when exact provider ID arrives',async()=>{
 const f=fixture();commonBrowserFixture.onAcquire=()=>revokeCommonBrowsers(f.storage,Date.now());
 const host=f.host();expect(await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read.'},f.ctx)).toMatchObject({ok:false});
 const row=f.rows.get('common-browser:fixture-task') as any;
 expect(row).toMatchObject({cleanup:'closed',allocation:'observed',session:{providerSessionId:'fixture-retained-provider'}});
 expect(commonBrowserFixture.ends).toBe(1);expect(host.attachments()).toHaveLength(0);expect(commonBrowserFixture.allocations).toBe(1);
});

for(const mode of ['cancel','maintain'] as const)it(`delayed ${mode} cleanup cannot overwrite a changed session generation`,async()=>{
 const f=fixture();const host=f.host();await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read.'},f.ctx);
 let reached!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>reached=r),gate=new Promise<void>(r=>release=r);
 commonBrowserFixture.onTerminate=async()=>{reached();await gate;};
 const cleanup=mode==='cancel'?host.cancel():maintainCommonBrowsers(f.storage,f.config,f.grant.expiresAt+1);await entered;
 const key='common-browser:fixture-task',prior=f.rows.get(key) as any;
 const successor={...prior,cleanup:undefined,session:{...prior.session,generation:prior.session.generation+1,providerSessionId:'different-exact-id'}};f.rows.set(key,successor);
 release();await cleanup;expect(f.rows.get(key)).toEqual(successor);expect(commonBrowserFixture.ends).toBe(1);
});

it('preserves bounded provider failure diagnostic through common caller without provider text',async()=>{
 const f=fixture();const {GeneralBrowserError}=await import('../src/channels/cloudflare-general-browser');
 commonBrowserFixture.onAcquire=()=>{throw new GeneralBrowserError('provider_unavailable',{status:402,code:'usage_limit',request_id:'request-123'});};
 const result=await f.host().handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read.'},f.ctx);expect(result).toMatchObject({ok:false,code:'rejected',source_taint:'external'});expect(JSON.stringify(result)).toContain('402');expect(JSON.stringify(result)).toContain('usage_limit');expect(JSON.stringify(result)).toContain('request-123');
});

it('registered dispatcher and post hooks preserve provider402 to model-bound result',async()=>{
 const f=fixture();const {GeneralBrowserError}=await import('../src/channels/cloudflare-general-browser');const {dispatchTool}=await import('../src/tools/dispatcher');const {buildSessionState}=await import('@waldo/contracts');
 commonBrowserFixture.onAcquire=()=>{throw new GeneralBrowserError('provider_unavailable',{status:402,code:'usage_limit',request_id:'request-123'});};
 const ctx={authenticatedUserId:'fixture-owner',runTools:OWNER_CHAT_RUN,assertTaskSourceCurrent:async()=>{},trigger:'user_message',egressAllowlist:['public-pages.fixture.invalid'],session:buildSessionState({trigger:'user_message',canary_tokens:['1111111111111111','2222222222222222','3333333333333333'],started_at:Date.now()}),hasApproval:()=>true,sourceTaint:null,toolArgSourceTaint:null,sanitise:(await import('../src/scribe/sanitiser')).sanitise} as never;
 const result=await dispatchTool({id:'fixture402',name:'browse_page',args:{url:'https://public-pages.fixture.invalid/a',instruction:'Read.'}},ctx,{handlers:[f.host().handler]});
 expect(result).toMatchObject({ok:false,reason:'tool_result_error',source_taint:'external'});expect(JSON.stringify(result)).toContain('402');expect(JSON.stringify(result)).toContain('usage_limit');expect(JSON.stringify(result)).toContain('request-123');
});

it('finite grants cannot bypass the established private-network boundary',async()=>{
 const f=fixture();(f.grant as {allowedOrigins:readonly string[]}).allowedOrigins=['https://127.0.0.1'];
 expect(await f.host().handler.handle({url:'https://127.0.0.1/private',instruction:'Read.'},f.ctx)).toMatchObject({ok:false});
 expect(commonBrowserFixture.allocations).toBe(0);
});

it('read result exposes the real retained session handle across fresh host reads',async()=>{
 const f=fixture(),first=await f.host().handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read.'},f.ctx) as any;
 const retained=f.rows.get('common-browser:fixture-task') as any;
 expect(first.data.session_handle).toBe(retained.session.id);
 const second=await f.host().handler.handle({url:'https://public-pages.fixture.invalid/b',instruction:'Read.'},f.ctx) as any;
 expect(second.data.session_handle).toBe(first.data.session_handle);expect(commonBrowserFixture.allocations).toBe(1);
});
it('normal browser host reads, types into an observed public input, reobserves and terminates one allocation',async()=>{
 const f=fixture(),host=f.host();
 const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'},f.ctx) as any;
 const filled=await host.actionHandler.handle({url:first.data.url,task:'Set the note',max_actions:1,command:{operation:'type',element_ref:first.data.elements[0].ref,value:'Owner note',intent:'read'}},f.ctx);
 expect(filled).toMatchObject({ok:true,data:{field_values:[{name:'Note',value:'Owner note'}],session_handle:first.data.session_handle}});
 const read=await host.actionHandler.handle({url:first.data.url,task:'Check the note',max_actions:1,command:{operation:'read',intent:'read'}},f.ctx);
 expect(read).toMatchObject({ok:true,data:{field_values:[{name:'Note',value:'Owner note'}]}});
 expect(commonBrowserFixture.allocations).toBe(1);expect(commonBrowserFixture.attachments).toBe(1);
 await host.cancel();expect(commonBrowserFixture.pages).toHaveLength(0);expect(commonBrowserFixture.ends).toBe(1);
});
it('uncertain native effects survive reobservation and cannot dispatch again',async()=>{
 const f=fixture(),host=f.host();const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'},f.ctx) as any;
 commonBrowserFixture.onFill=()=>{throw Error('lost native acknowledgement');};
 const command={url:first.data.url,task:'Set note',max_actions:1,command:{operation:'type',element_ref:first.data.elements[0].ref,value:'Owner note',intent:'read'}} as const;
 expect(await host.actionHandler.handle(command,f.ctx)).toMatchObject({ok:false});expect(commonBrowserFixture.effects).toBe(1);
 const observed=await host.handler.handle({url:first.data.url,instruction:'Inspect current state.'},f.ctx) as any;
 expect(observed).toMatchObject({ok:true,data:{action_outcome:'uncertain'}});
 expect(await host.actionHandler.handle({...command,command:{...command.command,element_ref:observed.data.elements[0].ref}},f.ctx)).toMatchObject({ok:false});
 expect(commonBrowserFixture.effects).toBe(1);expect(commonBrowserFixture.allocations).toBe(1);await host.cancel();
});
it('public-only browsing refuses native form Enter, sends, submit preparation and uploads without dispatch',async()=>{
 const f=fixture(),host=f.host();commonBrowserFixture.form=true;
 const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'},f.ctx) as any;
 expect(first).toMatchObject({ok:true});
 for(const command of [{operation:'type',element_ref:first.data.elements[0].ref,key:'Enter',intent:'read'},{operation:'type',element_ref:first.data.elements[0].ref,value:'Owner note',intent:'send'},{operation:'prepare_submit'},{operation:'upload',element_ref:first.data.elements[0].ref,file_id:'00000000-0000-4000-8000-000000000001',revision:1}] as const)
  expect(await host.actionHandler.handle({url:first.data.url,task:'Update form',max_actions:1,command} as never,f.ctx)).toMatchObject({ok:false});
 expect(commonBrowserFixture.effects).toBe(0);expect((f.rows.get('common-browser:fixture-task') as any).pending).toBeUndefined();await host.cancel();
});
it('registered dispatcher uses the existing host for native field observation and interaction',async()=>{
 const f=fixture(),host=f.host();const {dispatchTool}=await import('../src/tools/dispatcher');const {buildSessionState}=await import('@waldo/contracts');
 const ctx={...f.ctx as any,trigger:'user_message',egressAllowlist:['public-pages.fixture.invalid'],session:buildSessionState({trigger:'user_message',canary_tokens:['1111111111111111','2222222222222222','3333333333333333'],started_at:Date.now()}),hasApproval:()=>true,sourceTaint:null,toolArgSourceTaint:null,sanitise:(await import('../src/scribe/sanitiser')).sanitise} as never;
 const handlers=[host.handler,host.actionHandler];
 const first=await dispatchTool({id:'native-read',name:'browse_page',args:{url:'https://public-pages.fixture.invalid/a',instruction:'Read the note input.'}},ctx,{handlers}) as any;
 expect(first).toMatchObject({ok:true});
 const acted=await dispatchTool({id:'native-type',name:'browse_act',args:{url:first.data.url,task:'Set the note',max_actions:1,command:{operation:'type',element_ref:first.data.elements[0].ref,value:'Exact owner note',intent:'read'}}},ctx,{handlers});
 expect(acted).toMatchObject({ok:true,data:{field_values:[{value:'Exact owner note'}]},source_taint:'external'});
 expect(commonBrowserFixture.allocations).toBe(1);expect(commonBrowserFixture.effects).toBe(1);await host.cancel();
});

it('rejects an oversized encoded observation and clears earlier action eligibility before persistence',async()=>{
 const f=fixture(),host=f.host();
 const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'},f.ctx) as any;
 commonBrowserFixture.links=1;commonBrowserFixture.linkName='é'.repeat(140000);
 const oversized=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read again.'},f.ctx);
 expect(oversized).toMatchObject({ok:false});expect(JSON.stringify(oversized)).toContain('observation_oversize');
 const row=f.rows.get('common-browser:fixture-task') as any;
 expect(row.observation).toBeUndefined();expect(new TextEncoder().encode(JSON.stringify(row)).byteLength).toBeLessThan(131072);
 expect(await host.actionHandler.handle({url:first.data.url,task:'Set note',max_actions:1,command:{operation:'type',element_ref:first.data.elements[0].ref,value:'Must not dispatch',intent:'read'}},f.ctx)).toMatchObject({ok:false});
 expect(commonBrowserFixture.effects).toBe(0);expect(host.attachments()).toHaveLength(1);await host.cancel();
});

it('default serving reads close documents and reject retained interactions without the trusted capability',async()=>{
 const f=fixture();delete (f.config as {retainInteractions?:true}).retainInteractions;
 const host=f.host(),first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'},f.ctx) as any;
 expect(first.ok).toBe(true);expect(commonBrowserFixture.pages).toHaveLength(0);
 expect(await host.actionHandler.handle({url:first.data.url,task:'Set note',max_actions:1,command:{operation:'type',element_ref:first.data.elements[0].ref,value:'Unavailable',intent:'read'}},f.ctx)).toMatchObject({ok:false});
 expect(commonBrowserFixture.effects).toBe(0);await host.cancel();
});

it('near-full public observation evidence cannot prevent exact cancellation cleanup',async()=>{
 const f=fixture(),host=f.host();await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read'},f.ctx);
 const key='common-browser:fixture-task',row=f.rows.get(key) as any;
 row.observation.state.text='';
 row.observation.state.text='x'.repeat(131070-new TextEncoder().encode(JSON.stringify(row)).byteLength);
 f.rows.set(key,row);expect(new TextEncoder().encode(JSON.stringify(row)).byteLength).toBe(131070);
 await host.cancel();expect(commonBrowserFixture.ends).toBe(1);expect(commonBrowserFixture.pages).toHaveLength(0);
 expect(f.rows.get(key)).toMatchObject({cleanup:'closed',observation:undefined,tabs:[]});
});

 it.each(['goto','open_tab','close_tab'] as const)('durably fences failed %s readback before any replay',async operation=>{
 const f=fixture(),host=f.host();let first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read'},f.ctx) as any;
 if(operation==='close_tab')first=await host.actionHandler.handle({url:first.data.url,task:'Open B',max_actions:1,command:{operation:'open_tab',url:'https://public-pages.fixture.invalid/b'}},f.ctx) as any;
 const command=operation==='close_tab'?{operation,tab_ref:first.data.tabs[0].ref}:{operation,url:'https://public-pages.fixture.invalid/b'};
 const args={url:first.data.url,task:'Native change',command} as any;
 if(operation==='close_tab')commonBrowserFixture.onClose=()=>{commonBrowserFixture.onClose=undefined;throw Error('lost close acknowledgement');};else commonBrowserFixture.onGoto=()=>{throw Error('lost navigation acknowledgement');};
 expect(await host.actionHandler.handle(args,f.ctx)).toMatchObject({ok:false});
 expect(f.rows.get('common-browser:fixture-task')).toMatchObject({action:{state:'uncertain'}});
 const count=operation==='close_tab'?commonBrowserFixture.tabCloses:commonBrowserFixture.navigations;
 commonBrowserFixture.onGoto=undefined;commonBrowserFixture.onClose=undefined;
 const observed=await host.handler.handle({url:first.data.url,instruction:'Observe changed state'},f.ctx) as any;
 expect(observed).toMatchObject({ok:true,data:{action_outcome:'uncertain'}});
 const afterRead=operation==='close_tab'?commonBrowserFixture.tabCloses:commonBrowserFixture.navigations;
 expect(afterRead).toBeGreaterThanOrEqual(count);
 expect(await host.actionHandler.handle({...args,url:observed.data.url},f.ctx)).toMatchObject({ok:false});
 expect(operation==='close_tab'?commonBrowserFixture.tabCloses:commonBrowserFixture.navigations).toBe(afterRead);await host.cancel();
 });


it('selects an observed enabled public filter and publishes semantic selected state',async()=>{
 const f=fixture();commonBrowserFixture.filters=true;const host=f.host();
 const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read filters.'},f.ctx) as any;
 const select=first.data.elements.find((row:any)=>row.name==='Region');
 const result=await host.actionHandler.handle({url:first.data.url,task:'Choose the North filter',session_handle:first.data.session_handle,command:{operation:'select',element_ref:select.ref,value:'north'}} as never,f.ctx) as any;
 expect(result).toMatchObject({ok:true,data:{elements:expect.arrayContaining([{ref:expect.any(String),role:'combobox',name:'Region',tag:'select',disabled:false,options:expect.arrayContaining([{value:'north',label:'North',disabled:false,selected:true}])}])}});
 expect(commonBrowserFixture.allocations).toBe(1);
 await host.cancel();
});

it('returns native accessibility context and verified desired checkbox state on the exact retained session',async()=>{
 const f=fixture();commonBrowserFixture.filters=true;const host=f.host();
 const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read available filters.'},f.ctx) as any;
 expect(first.data.accessibility_snapshot).toContain('"name":"Available only"');
 const checkbox=first.data.elements.find((row:any)=>row.name==='Available only');
 expect(checkbox.checked).toBe(false);
 const result=await host.actionHandler.handle({url:first.data.url,task:'Show available only',session_handle:first.data.session_handle,command:{operation:'set_checked',element_ref:checkbox.ref,checked:true}} as never,f.ctx) as any;
 expect(result).toMatchObject({ok:true,data:{session_handle:first.data.session_handle}});
 expect(result.data.elements.find((row:any)=>row.name==='Available only').checked).toBe(true);
 expect(result.data.accessibility_snapshot).toContain('"checked":true');
 expect(commonBrowserFixture.allocations).toBe(1);await host.cancel();
});

it('a disabled public option is refused without dispatching a selection or granting another session',async()=>{
 const f=fixture();commonBrowserFixture.filters=true;const host=f.host();
 const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read filters.'},f.ctx) as any;
 const select=first.data.elements.find((row:any)=>row.name==='Region');
 expect(await host.actionHandler.handle({url:first.data.url,task:'Choose unavailable',session_handle:first.data.session_handle,command:{operation:'select',element_ref:select.ref,value:'closed'}} as never,f.ctx)).toMatchObject({ok:false});
 expect(commonBrowserFixture.effects).toBe(0);expect(commonBrowserFixture.allocations).toBe(1);await host.cancel();
});

it('continues beyond four observations, keeping every recent page image within the providers\' count and the request\'s bytes',async()=>{
 const f=fixture(),host=f.host(),url='https://public-pages.fixture.invalid/a';
 const first=await host.handler.handle({url,instruction:'Read.'},f.ctx);expect(first.ok).toBe(true);
 for(let step=0;step<8;step++){
  const result=await host.actionHandler.handle({url,task:'Observe the current page.',max_actions:1,command:{operation:'read'}},f.ctx);
  expect(result).toMatchObject({ok:true,data:{session_handle:host.sessionHandle()}});
  expect(host.attachments().length).toBeLessThanOrEqual(LLM_ATTACHMENTS_MAX);
  expect(host.attachments().reduce((sum:number,file:any)=>sum+file.data_base64.length,0)).toBeLessThanOrEqual(ATTACHED_BYTES_PER_REQUEST);
 }
 expect(host.attachments().length).toBeGreaterThan(4);
 expect(commonBrowserFixture.allocations).toBe(1);await host.cancel();expect(commonBrowserFixture.ends).toBe(1);
});
it('separates an admitted long task from the provider inactivity timeout',async()=>{
 const f=fixture();(f.grant as any).lifetimeMs=3_600_000;(f.grant as any).keepAliveMs=600_000;(f.grant as any).expiresAt=Date.now()+3_600_000;
 let idle:number|undefined;const load=f.config.loadSdk;f.config.loadSdk=async()=>{const sdk=await load();return {...sdk,acquire:async(binding:any,options:any)=>{idle=options.keep_alive;return sdk.acquire(binding,options);}} as never;};
 const host=f.host();expect(await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read.'},f.ctx)).toMatchObject({ok:true});expect(idle).toBe(600_000);
 expect((f.rows.get('common-browser:fixture-task') as any).session.expiresAt).toBeGreaterThan(Date.now()+3_500_000);await host.cancel();
});

const registered=async(f:ReturnType<typeof fixture>)=>{
 const {dispatchTool}=await import('../src/tools/dispatcher');const {buildSessionState}=await import('@waldo/contracts');
 const ctx={...f.ctx as any,trigger:'user_message',egressAllowlist:['public-pages.fixture.invalid'],session:buildSessionState({trigger:'user_message',canary_tokens:['1111111111111111','2222222222222222','3333333333333333'],started_at:Date.now()}),hasApproval:()=>true,sourceTaint:null,toolArgSourceTaint:null,sanitise:(await import('../src/scribe/sanitiser')).sanitise} as never;
 const host=f.host(),handlers=[host.handler,host.actionHandler];let call=0;
 return {host,run:(name:'browse_page'|'browse_act',args:unknown)=>dispatchTool({id:`registered-${++call}`,name,args},ctx,{handlers}) as Promise<any>};
};
it('an over-limit screenshot still returns the page as a text-only observation through the registered dispatcher',async()=>{
 const f=fixture();(f.grant as {maxScreenshotBytes:number}).maxScreenshotBytes=8;const {host,run}=await registered(f);
 const read=await run('browse_page',{url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'});
 expect(read).toMatchObject({ok:true,data:{text_only:true,text:'Option A costs 10 fictional tokens.',session_handle:host.sessionHandle()}});
 expect(JSON.stringify(read)).not.toContain('image_oversize');expect(host.attachments()).toHaveLength(0);
 // A page action on the same over-limit page completes as a known outcome; it does not become uncertain.
 const typed=await run('browse_act',{url:read.data.url,task:'Set the note',max_actions:1,command:{operation:'type',element_ref:read.data.elements[0].ref,value:'Owner note',intent:'read'}});
 expect(typed).toMatchObject({ok:true,data:{text_only:true,field_values:[{name:'Note',value:'Owner note'}]}});
 expect(f.rows.get('common-browser:fixture-task')).toMatchObject({action:{state:'observed'}});
 // Only an explicit screenshot save still reports image_oversize, and says what to use instead.
 const shot=await run('browse_act',{url:read.data.url,task:'Save a screenshot',max_actions:1,command:{operation:'screenshot'}});
 expect(shot).toMatchObject({ok:false});expect(JSON.stringify(shot)).toContain('image_oversize');expect(JSON.stringify(shot)).toContain('browse_act read');
 expect(commonBrowserFixture.allocations).toBe(1);await host.cancel();
});
it('failed reads and actions name the open session_handle and a next step, never only "inspect before retrying"',async()=>{
 const f=fixture();const {host,run}=await registered(f);
 const first=await run('browse_page',{url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'});expect(first.ok).toBe(true);
 commonBrowserFixture.onGoto=()=>{throw Error('lost navigation');};
 const failedRead=await run('browse_page',{url:'https://public-pages.fixture.invalid/b',instruction:'Read B.'});commonBrowserFixture.onGoto=undefined;
 expect(failedRead).toMatchObject({ok:false});
 const readText=JSON.stringify(failedRead);
 expect(readText).toContain(first.data.session_handle);expect(readText).toContain('provider_unavailable');expect(readText).toContain('Retry once');expect(readText).not.toContain('Inspect retained task state');
 const stale=await run('browse_act',{url:first.data.url,task:'Click a stale ref',max_actions:1,command:{operation:'type',element_ref:'e:stale-ref:0',value:'Note',intent:'read'}});
 expect(stale).toMatchObject({ok:false});
 const actText=JSON.stringify(stale);
 expect(actText).toContain(first.data.session_handle);expect(actText).toContain('browse_act read');expect(actText).not.toContain('Inspect the current page before retrying');
 await host.cancel();
});
it('cancel ends a retained session that has no current observation, whatever url it is given',async()=>{
 const f=fixture(),host=f.host();
 const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'},f.ctx) as any;expect(first.ok).toBe(true);
 commonBrowserFixture.links=1;commonBrowserFixture.linkName='é'.repeat(140000);
 expect(await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read again.'},f.ctx)).toMatchObject({ok:false});
 expect((f.rows.get('common-browser:fixture-task') as any).observation).toBeUndefined();
 expect(await host.actionHandler.handle({url:'https://public-pages.fixture.invalid/other',task:'Close the browser',max_actions:1,session_handle:first.data.session_handle,command:{operation:'cancel'}} as never,f.ctx)).toMatchObject({ok:true,data:{ended:true}});
 expect(commonBrowserFixture.ends).toBe(1);expect(f.rows.get('common-browser:fixture-task')).toMatchObject({cleanup:'closed'});
});
it('an over-limit PNG reaches the model as a smaller JPEG, while the owner\'s screenshot save still needs a PNG',async()=>{
 const f=fixture();(f.grant as {maxScreenshotBytes:number}).maxScreenshotBytes=40;commonBrowserFixture.jpeg=Uint8Array.from([0xff,0xd8,0xff,0xe0,...new Array(20).fill(0)]);
 const {host,run}=await registered(f);
 const read=await run('browse_page',{url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'});
 expect(read).toMatchObject({ok:true});expect(read.data.text_only).toBeUndefined();
 expect(host.attachments()).toEqual([expect.objectContaining({kind:'image',mime_type:'image/jpeg',filename:expect.stringMatching(/\.jpg$/),data_base64:expect.stringMatching(/^\/9j\//)})]);
 const shot=await run('browse_act',{url:read.data.url,task:'Save a screenshot',max_actions:1,command:{operation:'screenshot'}});
 expect(shot).toMatchObject({ok:false});expect(JSON.stringify(shot)).toContain('image_oversize');
 await host.cancel();
});
const deadlineHost=(f:ReturnType<typeof fixture>,deadline:()=>number)=>commonBrowserHost({storage:f.storage,config:f.config,ownerId:'fixture-owner',source:()=>({taskId:'fixture-task',revision:1,sources:['browser'],ready:true,startRef:'fixture-owner'}),assertCurrent:async()=>{},deadline,now:Date.now});
it('a read cut off by the turn deadline is transient, so a later turn can retry it',async()=>{
 const f=fixture();let deadline=Date.now()+60000;const host=deadlineHost(f,()=>deadline);
 const read=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.',retain_session:true} as never,f.ctx) as any;
 expect(read.ok).toBe(true);
 deadline=Date.now()-1;
 const late=await host.actionHandler.handle({session_handle:read.data.session_handle,url:'https://public-pages.fixture.invalid/a',task:'Read it.',max_actions:1,command:{operation:'read'}} as never,f.ctx) as any;
 expect(late).toMatchObject({ok:false,code:'transient'});expect(late.error).toContain('turn_deadline');
 deadline=Date.now()+60000;await host.cancel();
});
it('a deadline hit after an effect was prepared stays a refused, uncertain effect rather than a retryable one',async()=>{
 const f=fixture();let deadline=Date.now()+60000;const host=deadlineHost(f,()=>deadline);
 const read=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.',retain_session:true} as never,f.ctx) as any;
 commonBrowserFixture.onGoto=()=>{deadline=Date.now()-1;};
 const moved=await host.actionHandler.handle({session_handle:read.data.session_handle,url:'https://public-pages.fixture.invalid/a',task:'Open B.',max_actions:1,command:{operation:'goto',url:'https://public-pages.fixture.invalid/b'}} as never,f.ctx) as any;
 commonBrowserFixture.onGoto=undefined;
 expect(moved).toMatchObject({ok:false,code:'rejected'});
 expect((f.rows.get('common-browser:fixture-task') as any).action.state).toBe('uncertain');
 deadline=Date.now()+60000;await host.cancel();
});
it('browse_act back returns to the previous page as a read, and says so plainly when there is none',async()=>{
 const f=fixture(),host=f.host();
 const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.',retain_session:true} as never,f.ctx) as any;
 const none=await host.actionHandler.handle({session_handle:first.data.session_handle,url:first.data.url,task:'Go back.',max_actions:1,command:{operation:'back'}} as never,f.ctx) as any;
 expect(none).toMatchObject({ok:true,data:{back:'no_history',session_handle:first.data.session_handle}});
 const second=await host.handler.handle({url:'https://public-pages.fixture.invalid/b',instruction:'Read B.',session_handle:first.data.session_handle} as never,f.ctx) as any;
 expect(second).toMatchObject({ok:true,data:{url:'https://public-pages.fixture.invalid/b'}});
 const back=await host.actionHandler.handle({session_handle:first.data.session_handle,url:second.data.url,task:'Go back.',max_actions:1,command:{operation:'back'}} as never,f.ctx) as any;
 expect(back).toMatchObject({ok:true,data:{url:'https://public-pages.fixture.invalid/a',text:'Option A costs 10 fictional tokens.'}});
 expect(back.data.browser_action_session_handle).toBeUndefined();
 expect((f.rows.get('common-browser:fixture-task') as any).action).toBeUndefined();
 expect(commonBrowserFixture.allocations).toBe(1);
 await host.cancel();
});
it('Enter in a GET search form on an allowed origin dispatches, as the navigation it is',async()=>{
 const f=fixture(),host=f.host();commonBrowserFixture.form=true;commonBrowserFixture.formMethod='get';commonBrowserFixture.formAction='https://public-pages.fixture.invalid/search';
 const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'},f.ctx) as any;
 const searched=await host.actionHandler.handle({url:first.data.url,task:'Search',max_actions:1,command:{operation:'type',element_ref:first.data.elements[0].ref,key:'Enter',intent:'read'}},f.ctx);
 expect(searched).toMatchObject({ok:true});expect(commonBrowserFixture.effects).toBe(1);await host.cancel();
});
it('a POST form submit is refused with the typed native_submit_requires_card before dispatch, never as an unknown outcome',async()=>{
 const f=fixture(),host=f.host();commonBrowserFixture.form=true;
 const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'},f.ctx) as any;
 const refused=await host.actionHandler.handle({url:first.data.url,task:'Submit',max_actions:1,command:{operation:'type',element_ref:first.data.elements[0].ref,key:'Enter',intent:'read'}},f.ctx);
 expect(refused).toMatchObject({ok:false,code:'rejected'});
 const text=JSON.stringify(refused);expect(text).toContain('native_submit_requires_card');expect(text).not.toContain('outcome is unknown');
 expect(commonBrowserFixture.effects).toBe(0);expect((f.rows.get('common-browser:fixture-task') as any).action).toBeUndefined();await host.cancel();
});
it('a control inside a bot-verification widget is refused with the typed verification_challenge before dispatch; the same control outside one is not',async()=>{
 const f=fixture(),host=f.host();commonBrowserFixture.challenge=true;
 const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'},f.ctx) as any;
 const refused=await host.actionHandler.handle({url:first.data.url,task:'Tick the box',max_actions:1,command:{operation:'click',element_ref:first.data.elements[0].ref}},f.ctx);
 expect(refused).toMatchObject({ok:false,code:'rejected'});
 const text=JSON.stringify(refused);expect(text).toContain('verification_challenge');expect(text).toContain('owner_login');expect(text).not.toContain('outcome is unknown');
 expect(commonBrowserFixture.effects).toBe(0);expect((f.rows.get('common-browser:fixture-task') as any).action).toBeUndefined();
 commonBrowserFixture.challenge=false;
 const read=await host.actionHandler.handle({url:first.data.url,task:'Read again',max_actions:1,command:{operation:'read'}},f.ctx) as any;
 expect(await host.actionHandler.handle({url:read.data.url,task:'Click the note',max_actions:1,command:{operation:'click',element_ref:read.data.elements[0].ref}},f.ctx)).toMatchObject({ok:true});
 expect(commonBrowserFixture.effects).toBe(1);await host.cancel();
});
it('a GET form whose action leaves the granted origins is refused before dispatch',async()=>{
 const f=fixture(),host=f.host();commonBrowserFixture.form=true;commonBrowserFixture.formMethod='get';commonBrowserFixture.formAction='https://elsewhere.fixture.invalid/search';
 const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'},f.ctx) as any;
 const refused=await host.actionHandler.handle({url:first.data.url,task:'Search',max_actions:1,command:{operation:'type',element_ref:first.data.elements[0].ref,key:'Enter',intent:'read'}},f.ctx);
 expect(refused).toMatchObject({ok:false,code:'rejected'});expect(JSON.stringify(refused)).toContain('native_submit_requires_card');
 expect(commonBrowserFixture.effects).toBe(0);await host.cancel();
});
it('a link-heavy long page is read and acted on: the checkpoint keeps only the shown refs, never the page text',async()=>{
 const f=fixture(),host=f.host();commonBrowserFixture.links=1500;commonBrowserFixture.text='Fictional encyclopedia paragraph. '.repeat(3000);
 const first=await host.handler.handle({url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'},f.ctx) as any;
 expect(first).toMatchObject({ok:true});expect(first.data.elements).toHaveLength(64);expect(first.data.text.length).toBeGreaterThan(100_000);
 // Past the dispatcher's inline size the whole page is stored; the model is shown every ref and the text's opening.
 for(const shown of [host.handler.spill!(first.data),host.actionHandler.spill!(first.data)] as any[]){
  expect(JSON.stringify(shown).length).toBeLessThanOrEqual(TOOL_SPILL_VIEW_MAX_CHARS);
  expect(shown.elements.map((element:any)=>element.ref)).toEqual(first.data.elements.map((element:any)=>element.ref));
  expect(shown.text_chars).toBe(first.data.text.length);expect(first.data.text.startsWith(shown.text_opening)).toBe(true);expect(shown).not.toHaveProperty('text');
 }
 const stored=JSON.stringify(f.rows.get('common-browser:fixture-task'));
 expect(stored).not.toContain('Fictional encyclopedia paragraph');expect(stored).not.toContain('Fictional_article_63_');
 const filled=await host.actionHandler.handle({url:first.data.url,task:'Set the note',max_actions:1,command:{operation:'type',element_ref:first.data.elements[0].ref,value:'Owner note',intent:'read'}},f.ctx);
 expect(filled).toMatchObject({ok:true});expect(commonBrowserFixture.effects).toBe(1);
 const unshown=first.data.elements[63].ref.replace(/:63$/,':200');
 expect(await host.actionHandler.handle({url:first.data.url,task:'Open an unshown link',max_actions:1,command:{operation:'click',element_ref:unshown}},f.ctx)).toMatchObject({ok:false});
 expect(commonBrowserFixture.effects).toBe(1);await host.cancel();
});
it('through the dispatcher, a long page is stored whole: the model sees its refs and reads the last paragraph back',async()=>{
 const f=fixture(),host=f.host();commonBrowserFixture.links=1500;commonBrowserFixture.text=`${'Fictional encyclopedia paragraph. '.repeat(1500)}Closing fictional line.`;
 const store=inMemoryToolOutputStore(),ctx={...(f.ctx as ToolDispatcherContext),egressAllowlist:['public-pages.fixture.invalid'],trigger:'user_message',hasApproval:()=>true,sourceTaint:null,toolArgSourceTaint:null,sanitise,
  session:buildSessionState({trigger:'user_message',canary_tokens:['1111111111111111','2222222222222222','3333333333333333'],started_at:1_700_000_000_000})} as ToolDispatcherContext;
 const result=await dispatchTool({id:'c1',name:'browse_page',args:{url:'https://public-pages.fixture.invalid/a',instruction:'Read A.'}},ctx,{handlers:[host.handler as never],offload:store}) as any;
 expect(result).toMatchObject({ok:true,source_taint:'external',data:{read_with:'read_tool_output',truncated:false}});
 expect(result.data.inline.elements).toHaveLength(64);expect(result.data.head).toBeUndefined();
 const read=readToolOutputHandler(store);let whole='',offset:number|null=0;
 while(offset!==null){const page=await read.handle({id:result.data.stored_output,offset}) as any;whole+=page.data.text;offset=page.data.next_offset;}
 expect(whole).toContain('Closing fictional line.');await host.cancel();
});
