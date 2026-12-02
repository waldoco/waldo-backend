// Owner-scoped read projection. No initializer, model calls, URLs or mutation helpers.
import { holdsIn } from '../memory/forget-guard';
import type { Claim } from '../memory/claims';
import { NODE_STATEMENT, nodeConfirmation, nodeSources } from '../memory/node-sources';
export const MEMORY_GRAPH_PATH='/console/dashboard/api/v1/memory';
type Row=Record<string,unknown>;
const text=(v:unknown)=>typeof v==='string'?v:'';
const id=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>0;
const validDate=(v:unknown)=>typeof v==='string'&&v.length>0&&Number.isFinite(Date.parse(v));
const finite=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?v:null;
const ref=(scope:string,kind:string,n:number)=>`${scope}:${kind}:${n}`;
// held: what a forget is still clearing (its topics and the words of claims mid-purge). Items that carry one are left out
// and the rest is shown, marked partial; an interpretation resting on a left-out claim goes with it. Nothing else is left
// out: a value Waldo could not read is shown as null and a pattern whose support cannot be read is shown as incomplete, so the
// app renders all of it.
export const projectMemoryGraph=(input:Readonly<{scope:string;claims:readonly Row[];nodes:readonly Row[];edges:readonly Row[];complete:boolean;unavailable?:boolean;purgePending?:boolean;held?:readonly string[]}>)=>{
 let partial=!input.complete;const suppressed=input.claims.filter(c=>c.status==='purging'||c.status==='forgotten');
 // A claim mid-purge adds its text, not its evidence: evidence is often a shared citation ("owner agreed"), and the owner's
 // own quoted words reach held through the forget's custody.
 const holds=holdsIn([...(input.held??[]),...suppressed.map(c=>text(c.text))]);
 // A node statement is the owner's yes to a node's words: it is not listed as a claim, it only confirms its node.
 const kept=input.claims.filter(c=>!holds(text(c.text),text(c.evidence),text(c.source_ref),text(c.aliases)));
 const heldIds=new Set(input.claims.filter(c=>id(c.id)&&(!kept.includes(c)||c.status==='purging'||c.status==='forgotten')).map(c=>c.id as number));
 const statements=new Set(kept.filter(c=>c.kind===NODE_STATEMENT&&c.status==='active'&&id(c.id)).map(c=>c.id as number));
 const statementRows=new Set(input.claims.filter(c=>c.kind===NODE_STATEMENT&&id(c.id)).map(c=>c.id as number));
 const claims=kept.filter(c=>c.kind!==NODE_STATEMENT).filter(c=>id(c.id)&&['active','promoted'].includes(text(c.status))&&!text(c.text).includes('[forgotten]')).map(c=>({id:ref(input.scope,'claim',c.id as number),local_id:c.id as number,kind:text(c.kind),text:text(c.text),source:text(c.source),origin:['owner','agent','shared','untrusted'].includes(text(c.origin))?text(c.origin):'legacy',status:text(c.status),evidence:{kind:'writer_note' as const,text:text(c.evidence)},source_reference:{state:text(c.source_ref)?'unverified' as const:'unavailable' as const,link:null,visibility:'withheld_unverified_pointer' as const,retrievable:false},recorded_at:text(c.created_at),writer_seen_count:Number.isSafeInteger(c.seen_count)&&Number(c.seen_count)>=1?Number(c.seen_count):null}));
 if(input.claims.some(c=>!id(c.id)||!['active','promoted','dismissed','purging','forgotten','superseded'].includes(text(c.status))))partial=true;
 const byId=new Map(claims.map(c=>[c.local_id,c]));
 // Pending purge can leave labels/summaries/edges quoting a forgotten claim.
 // Fail closed for interpretations until existing purge completes, not a delete guarantee.
 const nodes=input.nodes.filter(n=>!holds(text(n.label),text(n.summary))).filter(n=>id(n.id)&&!text(n.label).includes('[forgotten]')&&!text(n.summary).includes('[forgotten]')).map(n=>{
  let support:number[]=[];let valid=true;try{const value=JSON.parse(text(n.supporting_spots));if(!Array.isArray(value)||!value.every(id))valid=false;else support=[...new Set(value)];}catch{valid=false}
  const available=support.filter(i=>byId.has(i)||statements.has(i)),cited=available.filter(i=>!statements.has(i));
  // A node whose note was replaced or dismissed stays reachable, marked incomplete and never confirmed, so the owner can
  // correct or forget it, and so is one whose support cannot be read or was never stored. One whose note is being forgotten
  // or is held by a forget stays hidden.
  const missing=support.filter(i=>!available.includes(i)),lost=missing.filter(i=>!statementRows.has(i));
  // A forget still running may be what removed a note or emptied the list, so while one runs no unreadable support is shown.
  if(missing.some(i=>heldIds.has(i))||(input.purgePending&&(!valid||!support.length||missing.length>0))){partial=true;return null;}
  const incomplete=!valid||!support.length||lost.length>0;
  const supports=input.claims.filter(c=>available.includes(c.id as number)) as unknown as Claim[],worded={id:n.id as number,label:text(n.label),summary:text(n.summary),supporting_spots:JSON.stringify(available)};
  const sourceRefs=new Set(supports.filter(c=>c.kind!==NODE_STATEMENT).map(c=>text(c.source_ref)).filter(Boolean));
  const estimate=finite(n.strength);
  return{id:ref(input.scope,'node',n.id as number),local_id:n.id as number,type:'interpretation' as const,label:text(n.label),summary:text(n.summary),domain:text(n.domain),stored_status:text(n.status),recorded_active_at:text(n.last_confirmed),estimate:estimate!==null&&estimate>=0&&estimate<=1?estimate:null,estimate_kind:'uncalibrated_model_estimate' as const,support:{state:!valid?'invalid' as const:incomplete?'incomplete' as const:'stored_links' as const,claim_ids:cited.map(i=>ref(input.scope,'claim',i)),unavailable_count:lost.length,distinct_source_refs:sourceRefs.size,independent_observations:'unverified' as const},sources:nodeSources(supports,worded),confirmation:incomplete?'waldos_read' as const:nodeConfirmation(supports,worded)};
 }).filter((n):n is NonNullable<typeof n>=>n!==null);
 if(nodes.length!==input.nodes.length)partial=true;
 const nodeIds=new Set(nodes.map(n=>n.local_id));
 const associations=input.edges.filter(e=>id(e.from_id)&&id(e.to_id)&&e.from_id!==e.to_id&&nodeIds.has(e.from_id)&&nodeIds.has(e.to_id)).map(e=>({from:ref(input.scope,'node',e.from_id as number),to:ref(input.scope,'node',e.to_id as number),relation:text(e.relation),state:'unverified_association' as const,estimate:finite(e.strength)!==null&&Number(e.strength)>=0&&Number(e.strength)<=1?Number(e.strength):null,writer_evidence_count:finite(e.evidence_count)!==null&&Number.isSafeInteger(e.evidence_count)&&Number(e.evidence_count)>=1?Number(e.evidence_count):null,evidence_links:[] as string[]}));
 if(associations.length!==input.edges.length)partial=true;
 if(suppressed.length||input.purgePending||(input.held??[]).length)partial=true;
 return{version:1 as const,state:input.unavailable?'unavailable' as const:partial?'partial' as const:'available' as const,complete:!partial&&!input.unavailable,claims,nodes,associations,unavailable_claim_count:suppressed.length,actions:[] as string[]};
};
export const readMemoryGraph=(sql:Pick<SqlStorage,'exec'>,scope:string)=>{
 const tables=new Set(sql.exec<{name:string}>("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('claims','constellation_nodes','constellation_edges','purge_pending','topic_purge_pending')").toArray().map(r=>r.name));
 const read=(name:string):Row[]=>tables.has(name)?sql.exec<Record<string,SqlStorageValue>>(`SELECT * FROM ${name}`).toArray():[];
 if(!tables.has('purge_pending'))return projectMemoryGraph({scope,claims:[],nodes:[],edges:[],complete:false,unavailable:!tables.has('claims')});
 const claims=read('claims');const pending=new Set(read('purge_pending').map(r=>r.claim_id));
 const safe=claims.map(c=>pending.has(c.id)?{...c,status:'purging'}:c);
 const purgeKnown=tables.has('purge_pending');
 const held=tables.has('topic_purge_pending')?read('topic_purge_pending').map(r=>text(r.topic)).filter(Boolean):[];
 return projectMemoryGraph({scope,claims:safe,nodes:purgeKnown?read('constellation_nodes'):[],edges:purgeKnown?read('constellation_edges'):[],purgePending:pending.size>0,held,complete:['claims','constellation_nodes','constellation_edges','purge_pending'].every(t=>tables.has(t)),unavailable:!tables.has('claims')});
};
