import assert from 'node:assert/strict';
import { runCustomCompaction } from '../../../dist/compact.js';
import { CompactionCoordinator } from '../../../dist/compaction-coordinator.js';
import { CompactionState } from '../../../dist/state.js';
import { DEFAULT_COMPACT_PLUS_SETTINGS, DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS } from '../../../dist/settings.js';
import { STRUCTURED_SUMMARY_TITLE, STRUCTURED_SUMMARY_HEADINGS } from '../../../dist/summary-schema.js';
import { extractBlockers, extractCurrentErrors } from '../../../dist/session-evidence.js';
import { ToolOutputPruningCoordinator } from '../../../dist/tool-output-pruning/coordinator.js';
import { ToolOutputPruningState } from '../../../dist/tool-output-pruning/state.js';
import { registerCompactPlusEventHandlers } from '../../../dist/events.js';
import { buildSummarizerInputs } from '../../../dist/tool-output-pruning/lifecycle.js';
import { captureBatch } from '../../../dist/tool-output-pruning/capture.js';
import { SessionManager } from '../../../node_modules/@earendil-works/pi-coding-agent/dist/index.js';

globalThis.fetch = async () => { throw new Error('Network forbidden in inspection'); };
const output = {};
const sentinel = 'PRIOR_MEMORY_SENTINEL_271828';
const summary = STRUCTURED_SUMMARY_TITLE + '\n\n' + STRUCTURED_SUMMARY_HEADINGS.map(h => h+'\n'+(h === '## Current Objective' ? sentinel : 'Preserve the current repair and its constraints.')).join('\n\n');
const model = {id:'offline-audit',name:'Offline audit',provider:'offline',api:'openai-completions',baseUrl:'https://example.invalid',reasoning:false,input:['text'],contextWindow:200000,maxTokens:8192,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
const usage = {input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
const user = text => ({role:'user',content:text,timestamp:1});
const assistant = text => ({role:'assistant',content:[{type:'text',text}],api:model.api,provider:model.provider,model:model.id,stopReason:'stop',usage,timestamp:2});
const history = [user('Task: finish the repair.'),assistant('The first inspection is complete.')];
const prefix = [user('Retain the additional constraint from the split turn.')];
const compatibility = streamFn => ({executionPath:'custom',helperArity:12,helperSupportsThinkingLevel:true,helperSupportsStreamFn:true,thinkingLevel:'minimal',streamFn,streamRoute:'session',reason:null});
const prep = split => ({firstKeptEntryId:'retained',messagesToSummarize:history,turnPrefixMessages:split?prefix:[],isSplitTurn:split,previousSummary:summary,tokensBefore:10000,fileOps:{read:new Set(),written:new Set(),edited:new Set()},settings:{enabled:true,reserveTokens:4096,keepRecentTokens:1000}});
const ctx = {model,signal:new AbortController().signal,hasUI:false,ui:{notify(){}},modelRegistry:{getApiKeyAndHeaders:async()=>({ok:true,apiKey:'offline-unused'})},hasPendingMessages:()=>false,getContextUsage:()=>({tokens:10000,percent:5}),sessionManager:{getSessionId:()=> 'offline-session',getLeafId:()=> 'offline-leaf',getBranch:()=>[],buildSessionProjection:()=>({messages:history})}};

for (const split of [false,true]) {
  const captures=[];
  const stream=async (_model,context,options)=>{
    const text=context.messages.map(m=>typeof m.content==='string'?m.content:m.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n')??'').join('\n');
    captures.push({priorSummaryCopies:text.split(sentinel).length-1,hasPrefix:text.includes('additional constraint from the split turn'),maxTokens:options?.maxTokens??'omitted/model-default',promptChars:text.length});
    return {result:async()=>assistant(summary)};
  };
  const attempt=await runCustomCompaction(prep(split),'standard',ctx,compatibility(stream),ctx.signal,{projected:[...history,...(split?prefix:[])]});
  assert.ok(attempt.result);
  assert.equal(captures.length,1);
  assert.equal(captures[0].priorSummaryCopies,2);
  output[split?'splitCustomPrompt':'ordinaryCustomPrompt']=captures[0];
}

const state=new CompactionState();
state.selectedMode='standard';
const stream=async()=>({result:async()=>assistant(summary)});
const coordinator=new CompactionCoordinator({state,pi:{},thresholdSettings:DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,getEffectiveUsage:()=>({tokens:10000,percent:5,contextWindow:200000,source:'native'}),persistTelemetrySnapshot:async()=>{}});
const draft=await coordinator.onSessionBeforeCompact({type:'session_before_compact',preparation:prep(false),branchEntries:[],reason:'manual',willRetry:false,signal:ctx.signal,streamFn:stream},ctx);
assert.ok(draft?.compaction);
assert.equal(state.pendingCompaction.previousSummaryPresent,false);
output.priorSummaryTelemetry={previousSummarySupplied:true,previousSummaryPresent:state.pendingCompaction.previousSummaryPresent};

let compactionStarts=0;
const restored=new CompactionState();
restored.lastCompactTokens=210000;
restored.lastCompactTime=1;
restored.lastModelKey='offline/offline-audit';
const unrelatedCtx={...ctx,compact:()=>{compactionStarts++;}};
const unrelatedCoordinator=new CompactionCoordinator({state:restored,pi:{},thresholdSettings:DEFAULT_COMPACT_PLUS_THRESHOLD_SETTINGS,getEffectiveUsage:()=>({tokens:205000,percent:75,contextWindow:300000,source:'native'}),persistTelemetrySnapshot:async()=>{}});
await unrelatedCoordinator.maybeAutoCompact(unrelatedCtx,'turn_end',0);
const startsWithUnscopedBaseline=compactionStarts;
restored.lastCompactTokens=0;
await unrelatedCoordinator.maybeAutoCompact(unrelatedCtx,'turn_end',0);
assert.equal(startsWithUnscopedBaseline,0);
assert.equal(compactionStarts,1);
output.unscopedRegrowthBaseline={oldSessionTokens:210000,newSessionTokens:205000,startsWithRestoredBaseline:startsWithUnscopedBaseline,startsWithoutRestoredBaseline:compactionStarts};

const err={role:'toolResult',toolCallId:'push',toolName:'bash',content:[{type:'text',text:'git push rejected: permission denied to upstream repository'}],isError:true,timestamp:1};
const success={role:'toolResult',toolCallId:'types',toolName:'run_typecheck',content:[{type:'text',text:'Typecheck passed successfully'}],isError:false,timestamp:2};
output.unrelatedValidation={before:{blockers:extractBlockers([err]),errors:extractCurrentErrors([err])},after:{blockers:extractBlockers([err,success]),errors:extractCurrentErrors([err,success])}};
assert.equal(output.unrelatedValidation.before.blockers.length,1);
assert.equal(output.unrelatedValidation.after.blockers.length,0);
assert.equal(output.unrelatedValidation.after.errors.length,0);

let branchReads=0;
const pruning=new ToolOutputPruningCoordinator({state:new ToolOutputPruningState(),getSettings:()=>({...DEFAULT_COMPACT_PLUS_SETTINGS})});
for(let i=0;i<3;i++) pruning.transformContext(history,{sessionManager:{getBranch:()=>{branchReads++;return []}}});
output.disabledPruning={contextRequests:3,rawBranchReads:branchReads};
assert.equal(branchReads,3);

const handlers=new Map();
const echoState=new CompactionState();
let echoWrites=0;
registerCompactPlusEventHandlers({on:(event,handler)=>handlers.set(event,handler)},{state:echoState,toolOutputPruning:{transformContext:()=>undefined},compactionCoordinator:{},persistTelemetrySnapshot:async()=>{echoWrites++}});
const messages=[{role:'compactionSummary',summary,tokensBefore:10000,timestamp:0},user('Continue the task.')];
const first=await handlers.get('context')({messages},{});
const second=await handlers.get('context')({messages},{});
assert.equal(first.messages[1].content[0].text,second.messages[1].content[0].text);
assert.equal(echoWrites,2);
output.focusEchoPersistence={freshContextRequests:2,persistenceCalls:echoWrites,echoTextUnchanged:first.messages[1].content[0].text===second.messages[1].content[0].text};

const manager=SessionManager.inMemory('/tmp');
const toolResult={role:'toolResult',toolCallId:'tc-disabled-budget',toolName:'bash',content:[{type:'text',text:'x'.repeat(4000)}],isError:false,timestamp:3};
const entryId=manager.appendMessage(toolResult);
const pruneState=new ToolOutputPruningState();
pruneState.addFinalizedRecord({recordId:'rec',entryId,toolCallId:toolResult.toolCallId,toolName:'bash',timestamp:3,chars:4000,isError:false,summary:'old summary',shortRef:'t1',argsPreview:null,fallbackSnippets:null});
const enabled={...DEFAULT_COMPACT_PLUS_SETTINGS,experimentalToolOutputPruning:true,toolOutputPruningMode:'agent-message'};
const p=new ToolOutputPruningCoordinator({state:pruneState,getSettings:()=>enabled});
const after=p.transformContext(manager.buildSessionProjection().messages,{sessionManager:manager});
assert.equal(after?.prunedCount,1);

let payloadReads=0;
const wide=[];
for(let i=0;i<20000;i++) Object.defineProperty(wide,i,{enumerable:true,get(){payloadReads++;return 'x';}});
const keyEvent={preparation:{...prep(false),messagesToSummarize:[{role:'assistant',content:[{type:'toolCall',id:'wide',name:'tool',arguments:{items:wide}}]}]}};
const key=coordinator.summarizationCutKey(keyEvent,ctx);
assert.equal(key.partial,true);
assert.equal(payloadReads,20000);
output.structuralBudget={documentedNodeBudget:10000,arrayItemsRead:payloadReads,markedPartial:key.partial};

const bulkState=new ToolOutputPruningState();
const bulkResults=Array.from({length:33},(_,i)=>({...toolResult,toolCallId:'bulk-'+i}));
const captured=captureBatch(assistant('Completed tool batch'),bulkResults,1,42,enabled,bulkState);
assert.equal(captured.records.length,33);
const bulkEntries=bulkResults.map((message,i)=>({type:'message',id:'bulk-entry-'+i,message}));
const inputs=buildSummarizerInputs(captured.records,bulkEntries,enabled);
assert.equal(inputs,null);
output.pruningBatchLimits={captured:captured.records.length,summarizerInputAccepted:inputs!==null};

const realNow=Date.now;
try {
  Date.now=()=>1000000;
  const start=Date.now();
  state.pendingCompaction={...state.pendingCompaction,timestamp:start};
  Date.now=()=>start+180000;
  await coordinator.onSessionCompact({fromExtension:true,compactionEntry:{summary,details:{timestamp:start},timestamp:new Date(Date.now()).toISOString()}},ctx);
  output.cooldownAfterSlowSummary={summaryDurationMs:180000,configuredCooldownMs:120000,lastCompactTime:state.lastCompactTime,completionTime:Date.now(),onCooldown:state.isOnCooldown(120000)};
  assert.equal(output.cooldownAfterSlowSummary.onCooldown,false);
} finally { Date.now=realNow; }
console.log(JSON.stringify(output,null,2));
