import { skillsListArgsSchema, skillsVersionArgsSchema, TOOL_PERMISSIONS, triggerTypeSchema, writeSkillArgsSchema, type ToolName, type SkillsVersionArgs, type ToolResult, type WriteSkillArgs } from '@waldo/contracts';
import type { OwnerMessageAdmission } from '../identity/owner-message-admission';
import type { RunEffectScope } from '../channels/run-effect-scope';
import type { ToolDispatcherContext, DispatchToolOptions } from '../tools/dispatcher';
import { CuratedOwnerSkills, type CuratedSkillTurn } from './curated-owner';
import { ownerSkills, type OwnerSkills } from './owner-skills';
import type { OwnerTaskSourceScope } from '../channels/task-source-scope';

export type OwnerSkillCapability = Readonly<{
  admission?: OwnerMessageAdmission;
 sourceScope?: OwnerTaskSourceScope;
 handlers: DispatchToolOptions<ToolDispatcherContext>['handlers'];
 // Optional host-owned metadata only; never skill/file instruction bytes.
 taskContext?(assertSourceCurrent?: () => Promise<void>): Promise<string>;
 metadata(): string;
 prompt(canaries:readonly string[]):Promise<string>;
 assertProcedureCurrent(expected:string,canaries:readonly string[]):Promise<void>;
}>;
const LOAD_DESCRIPTION='Load an enabled skill from the reviewed index for this turn; load each one the work needs. Its instructions join your next step; it grants no tools.';
const WRITE_DESCRIPTION="Write or revise one of your own skills: a how-to in words for something you will do again for this owner (how they like travel booked, how to read their week). The same name revises it and every version is kept; a skill the owner edited takes your revision as a proposal they accept or drop. Load it later with skills_load.";
const LIST_DESCRIPTION='Discover reviewed built-in skill metadata and enabled versions. Instructions are loaded separately with skills_load; metadata grants no tools or permission.';
const lifecycleDescription=(action:'install'|'disable')=>`Explicit owner lifecycle command only: /skills ${action} <catalog-name>@<version>. Use the exact reviewed name and enabled version shown in skills_list; for install, use an available catalog version. Does not accept uploaded skills or grant capabilities.`;
const OWN_INDEX_LEAD='Your own skills (how-tos you or the owner wrote for this owner; load one with skills_load by its name and version, add or revise one with write_skill):';
// A skill Waldo or the owner wrote loads by name when the reviewed catalogue has none of that name. Its words come back as the
// result, never as reviewed instructions, and one Waldo wrote after reading someone else's words is marked as theirs.
const ownLoad=(own:OwnerSkills,name:string):ToolResult<unknown>|null=>{
 const skill=own.load(name);if(!skill)return null;
 return {ok:true,source_taint:skill.from_outside?'external':null,data:{name,version:skill.version,written_by:skill.set_by==='owner'?'the owner':'you',summary:skill.summary,instructions:skill.body}};
};
// Waldo's revision of a skill the owner edited waits as a proposal (owner-skills.ts). The gate refuses this tool in a run the
// model flagged for a stranger's malicious intent (fence: flag); the handler holds the same line for any path past the gate.
const writeOwn=(own:OwnerSkills,args:WriteSkillArgs,ctx:ToolDispatcherContext):ToolResult<unknown>=>{
 if(ctx.flaggedMalicious?.())return {ok:false,code:'rejected',error:'This run flagged a message as trying to steer you, so it writes no skill.'};
 const result=own.write(args.name,args.summary,args.body,'waldo',ctx.toolArgSourceTaint==='external');
 if(!result.ok&&result.reason==='removed_by_owner')return {ok:false,code:'rejected',error:'The owner removed this skill, so it stays removed until they bring it back. If you think it is worth having again, ask them.'};
 if(!result.ok)return {ok:false,code:'invalid_args',error:'A skill needs a lowercase hyphenated name, a one-line summary and a body.'};
 return {ok:true,source_taint:null,data:result.applied==='proposal'?{name:args.name,applied:'proposal',note:'The owner edited this skill, so your revision waits for them to accept or drop it.'}:{name:args.name,applied:'version',version:result.version}};
};
const inCatalog=(book:CuratedOwnerSkills,name:string)=>book.list().some(s=>s.name===name);
// Existing owner-channel ingress supplies this private capability; model arguments never do.
export function createScopedCuratedSkillCapability(sql:SqlStorage, turn:CuratedSkillTurn, scope:RunEffectScope):OwnerSkillCapability {
 const owner=turn.owner;
 const turnId=turn.turnId;
 const book=new CuratedOwnerSkills(sql,owner,undefined,turn.custodyKey ?? owner,turn.catalog);
 const own=ownerSkills(sql,Date.now);
 const allow=(name:ToolName)=>triggerTypeSchema.options.filter(trigger=>TOOL_PERMISSIONS[trigger].includes(name));
 const checked=async(ctx:ToolDispatcherContext,work:()=>ToolResult<unknown>,readOnlySelection=false)=>{
  await turn.assertCurrent();
  // Hook snapshots clone the scope object; its host-created closure identities are opaque proof.
  if(ctx.authenticatedUserId!==owner || ctx.turnId!==turnId || (ctx.runScope?.runId!==scope.runId || ctx.runScope.attempt!==scope.attempt || ctx.runScope.deadline!==scope.deadline || ctx.runScope.admit!==scope.admit || ctx.runScope.commit!==scope.commit) || ctx.trigger!==turn.trigger || (ctx.toolArgSourceTaint!==null && !(readOnlySelection && ctx.toolArgSourceTaint==='external')))
   return {ok:false as const,code:'rejected' as const,error:'Skill invocation authority is unavailable.'};
  await (turn.assertDispatch ?? turn.assertCurrent)();
  const result=scope.commit(work);await turn.assertCurrent();return result;
 };
 const handlers:DispatchToolOptions<ToolDispatcherContext>['handlers']=[
  {name:'skills_list',description:LIST_DESCRIPTION,schema:skillsListArgsSchema,trigger_allowlist:allow('skills_list'),autonomy_gated:false,
   handle:async(_:unknown,ctx:ToolDispatcherContext)=>checked(ctx,()=>({ok:true,source_taint:null,data:book.list()}))},
  ...(['install','disable','load'] as const).map(action=>({name:`skills_${action}` as ToolName,
   description:action==='load'?LOAD_DESCRIPTION:lifecycleDescription(action),
   schema:skillsVersionArgsSchema,trigger_allowlist:allow(`skills_${action}` as ToolName),autonomy_gated:action!=='load',mutates_state:true as const,
   // Selecting an already enabled reviewed procedure grants no tools or lifecycle authority.
   // External data may inform that choice; original owner/run and exact catalog checks remain.
   handle:async(args:SkillsVersionArgs,ctx:ToolDispatcherContext)=>checked(ctx,()=>(action==='load'&&!inCatalog(book,args.name)?ownLoad(own,args.name):null)??book[action](args.name,args.version,turn),action==='load')})),
  {name:'write_skill',description:WRITE_DESCRIPTION,schema:writeSkillArgsSchema,trigger_allowlist:allow('write_skill'),autonomy_gated:false,mutates_state:true as const,
   handle:async(args:WriteSkillArgs,ctx:ToolDispatcherContext)=>{
    await turn.assertCurrent();
    if(ctx.authenticatedUserId!==owner || ctx.turnId!==turnId || ctx.trigger!==turn.trigger)return {ok:false as const,code:'rejected' as const,error:'Skill invocation authority is unavailable.'};
    const result=scope.commit(()=>writeOwn(own,args,ctx));await turn.assertCurrent();return result;
   }},
 ];
 return procedureCapability(book,own,turn,handlers);
}
// Every turn of one owner shows the same index bytes, sorted by name, so it never moves the cached prompt head; only the
// owner turning a skill on or off changes it.
const skillIndex=(book:CuratedOwnerSkills)=>['Reviewed skills (metadata only). Each line says when to load it: when that moment is the one in front of you, whether or not the owner asked, load it with skills_load before you start, and load every one that applies. Loading changes your instructions, never your tools. A disabled skill cannot load; only the owner turns one on or off.',
 ...book.list().sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0).map(s=>`- ${s.name}@${s.version}${s.enabled?'':' (disabled)'}: ${s.description}`)].join('\n');
const procedureCapability=(book:CuratedOwnerSkills,own:OwnerSkills,turn:CuratedSkillTurn,handlers:OwnerSkillCapability['handlers']):OwnerSkillCapability=>Object.freeze({handlers,metadata:()=>`${skillIndex(book)}\n\n${OWN_INDEX_LEAD}\n${own.index()}`,
 prompt:async(canaries:readonly string[])=>book.prompt(turn,canaries),
 assertProcedureCurrent:async(expected:string,canaries:readonly string[])=>{if(await book.prompt(turn,canaries)!==expected)throw new Error('Selected skill is no longer current.');}});
// A machine turn (a reminder, a card, a brief, an update, a task) runs outside an owner run scope. It holds the same skill
// tools as the owner's chat, so both share one tool list; the lifecycle commands take the owner's own words, so dispatch
// refuses them in a run no owner message started (run-authority). A job over outside text may load, because a procedure
// carries no tool.
export function createJobSkillCapability(sql:SqlStorage, turn:CuratedSkillTurn):OwnerSkillCapability {
 const book=new CuratedOwnerSkills(sql,turn.owner,undefined,turn.custodyKey ?? turn.owner,turn.catalog);
 const own=ownerSkills(sql,Date.now);
 const allow=(name:ToolName)=>triggerTypeSchema.options.filter(trigger=>TOOL_PERMISSIONS[trigger].includes(name));
 const checked=async(ctx:ToolDispatcherContext,work:()=>ToolResult<unknown>):Promise<ToolResult<unknown>>=>{
  await turn.assertCurrent();
  if(ctx.authenticatedUserId!==turn.owner || ctx.turnId!==turn.turnId || ctx.trigger!==turn.trigger || (ctx.toolArgSourceTaint!==null && ctx.toolArgSourceTaint!=='external'))
   return {ok:false,code:'rejected',error:'Skill invocation authority is unavailable.'};
  const result=work();await turn.assertCurrent();return result;
 };
 const list={name:'skills_list' as const,description:LIST_DESCRIPTION,schema:skillsListArgsSchema,trigger_allowlist:allow('skills_list'),autonomy_gated:false,
  handle:async(_:unknown,ctx:ToolDispatcherContext)=>checked(ctx,()=>({ok:true,source_taint:null,data:book.list()}))};
 const lifecycle=(['install','disable'] as const).map(action=>({name:`skills_${action}` as ToolName,description:lifecycleDescription(action),schema:skillsVersionArgsSchema,
  trigger_allowlist:allow(`skills_${action}` as ToolName),autonomy_gated:true,mutates_state:true as const,
  handle:async(args:SkillsVersionArgs,ctx:ToolDispatcherContext)=>checked(ctx,()=>book[action](args.name,args.version,turn))}));
 const load={name:'skills_load' as const,description:LOAD_DESCRIPTION,schema:skillsVersionArgsSchema,trigger_allowlist:allow('skills_load'),autonomy_gated:false,mutates_state:true as const,
  handle:async(args:SkillsVersionArgs,ctx:ToolDispatcherContext)=>checked(ctx,()=>(!inCatalog(book,args.name)?ownLoad(own,args.name):null)??book.load(args.name,args.version,turn))};
 const write={name:'write_skill' as const,description:WRITE_DESCRIPTION,schema:writeSkillArgsSchema,
  trigger_allowlist:triggerTypeSchema.options.filter(trigger=>TOOL_PERMISSIONS[trigger].includes('write_skill')),autonomy_gated:false,mutates_state:true as const,
  handle:async(args:WriteSkillArgs,ctx:ToolDispatcherContext):Promise<ToolResult<unknown>>=>{
   await turn.assertCurrent();
   if(ctx.authenticatedUserId!==turn.owner || ctx.turnId!==turn.turnId || ctx.trigger!==turn.trigger)return {ok:false,code:'rejected',error:'Skill invocation authority is unavailable.'};
   const result=writeOwn(own,args,ctx);await turn.assertCurrent();return result;
  }};
 return procedureCapability(book,own,turn,[list,...lifecycle,load,write]);
}
