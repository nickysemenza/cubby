/**
 * Live JS heap of the built production Worker under synthetic workloads
 * (issue #5075). Each case starts a fresh local workerd isolate from the
 * `build:cf` manifest, adds one probe Durable Object that subclasses the real
 * `PurchaseImportRunAgent`, runs the case's steps in order, then attaches the
 * inspector late, forces a full GC and reads `Runtime.getHeapUsage`.
 *
 * No step reaches a network peer, database or household data: outbound fetch
 * answers 403, the model returns scripted Responses API streams and the
 * coordinator's run services are stubs. Numbers are the retained JS heap of
 * one local isolate, not Cloudflare's production accounting or a peak.
 *
 *   pnpm --dir apps/web run build:cf
 *   node apps/web/tooling/workerd/memory-bench.ts --runs 3
 *   node apps/web/tooling/workerd/memory-bench.ts --bundle <dir> --cases mail,mcp-list --json out.json
 *   node apps/web/tooling/workerd/memory-bench.ts --budget mail=110 --budget entry=60
 *
 * Steps resolve modules by their stable built path (`workerChunkFileName`)
 * and functions by their kept names (`keepNames`), never by minified export
 * aliases, so the same cases run against any build of this repository.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

const webRoot = path.resolve(import.meta.dirname, "../..");
const defaultWorkerDir = path.join(
  webRoot,
  ".cloudflare/output/v1/workers/default",
);

/** One module a step initializes: its built path and, when lazily wrapped, its `init_*` binding. */
interface ModuleTarget {
  readonly file: string;
  readonly init?: string;
}

/**
 * Module initializers, by built path. A lazily wrapped module (`__esmMin`)
 * evaluates only when its `init_*` export runs, so importing it alone would
 * measure nothing.
 */
const MODULES = {
  db: { file: "assets/server/db.js", init: "init_db" },
  derived: {
    file: "assets/server/db/derived-declarations.js",
    init: "init_derived_declarations",
  },
  bindings: {
    file: "assets/server/mcp/tool-bindings.js",
    init: "init_tool_bindings",
  },
  bg: { file: "assets/server/workflows/background-tasks/dispatch-v4.js" },
  runStep: { file: "assets/server/workflows/runs/run-step-executor.js" },
  dispatch: {
    file: "assets/domains/purchase-agent/server/service/dispatch.js",
  },
  computes: { file: "assets/server/workflows/derived-computes.js" },
  browser: {
    file: "assets/server/operation-runtime/browser-operation-dispatch.js",
  },
  router: { file: "assets/router.js" },
  mcp: { file: "assets/server/mcp/server.js", init: "init_server" },
  repair: {
    file: "assets/server/mcp/private-repair-read.js",
    init: "init_private_repair_read",
  },
} satisfies Record<string, ModuleTarget>;

/** Named workloads; a case is a comma list of steps run in one isolate. */
const CASES: Record<string, string> = {
  entry: "base",
  db: "db",
  derived: "derived",
  bindings: "bindings",
  browser: "browser",
  router: "router",
  bg: "bg",
  mcp: "mcp",
  "mcp-list": "mcp-list",
  services: "services",
  catalog: "catalog",
  "bg-mcp-router": "bg,mcp,router",
  mail: "turn",
  "mail-mcp": "turn,mcp",
  "mail-mcp-list": "turn,mcp-list",
  "mail-attachments": "turn,attachments",
  "mail-pair": "pair",
  "mail-routing": "routing",
  "mail-long": "long",
  "mail-long-observed": "long-observed",
  "mail-long-traced": "long-traced",
  // A placed queue Worker dispatches a coordinator while other deliveries
  // may initialize derived work. Load the same modules without running jobs.
  "queue-dispatch": "bg,db,runStep,dispatch,services",
  "queue-dispatch-derived": "bg,db,runStep,dispatch,services,computes",
  "mail-retry": "retry",
  "mail-retry-traced": "retry-traced",
  "mail-x3": "turn,turn,turn",
  "call-entity-read": "call:entity_read.get",
  "call-purchase-import-read": "call:purchase_import_read.mail_read",
  "call-shipments": "call:shipments.record",
  /** Pi's private repair calls beside its heap, then alone as their own isolate would hold them. */
  "repair-write-in-place": "turn,repair:read,repair:write",
  "repair-write-alone": "repair:read,repair:write",
  /** A mail turn, then one call to each family a Mail import Run writes or reads. */
  "mail-calls":
    "turn,call:purchase_import_read.mail_read,call:entity_read.get,call:shipments.record,call:entity.update,call:finance.allocate_settlement,call:purchase_import.prepare",
  "mail-calls-list":
    "turn,call:purchase_import_read.mail_read,call:entity_read.get,call:shipments.record,call:entity.update,call:finance.allocate_settlement,call:purchase_import.prepare,mcp-list",
};

const DEFAULT_CASES = [
  "entry",
  "db",
  "derived",
  "bindings",
  "bg",
  "mcp",
  "mcp-list",
  "services",
  "mail",
  "mail-mcp",
];

const RUN_ID = "12345678-1234-4123-8123-123456789012";

/** The `export{...}` clause of a built module, local name → exported alias. */
function exportAliases(source: string): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const clause of source.matchAll(/export\s*\{([^}]*)\}/gu))
    for (const part of clause[1]!.split(",")) {
      const [local, alias] = part.trim().split(/\s+as\s+/u);
      if (local) aliases.set(local, alias ?? local);
    }
  return aliases;
}

/** Steps reach modules through this probe; aliases come from the bundle being measured. */
function probeSource(initAliases: Record<string, string | null>): string {
  return `import {PurchaseImportRunAgent} from './index.js'
import { Buffer } from 'node:buffer'
const RUN_ID=${JSON.stringify(RUN_ID)}
let isolate
const MODULES=${JSON.stringify(
    Object.fromEntries(
      Object.entries(MODULES).map(([step, target]) => [
        step,
        { file: target.file, init: initAliases[step] ?? null },
      ]),
    ),
  )}
async function load(step){
  const target=MODULES[step]
  let mod
  try{mod=await import('./'+target.file)}catch(e){if(String(e).includes('No such module'))return null;throw e}
  if(target.init)mod[target.init]()
  return mod
}
// A dynamically imported module may export its bindings as a namespace object.
function named(mod,name){
  for(const value of Object.values(mod)){
    if(typeof value==='function'&&value.name===name)return value
    if(value&&typeof value==='object'&&typeof value[name]==='function')return value[name]
  }
  throw new Error('No export named '+name)
}
// Published catalogs must stay byte-identical across memory changes.
async function digest(value){
  const bytes=new TextEncoder().encode(JSON.stringify(value))
  const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))
  return {bytes:bytes.length,sha256:[...hash.slice(0,8)].map(b=>b.toString(16).padStart(2,'0')).join('')}
}
// A handoff resets the conversation. Inspect the tools actually sent to the
// model on each side of a change from incomplete to complete Email evidence.
function routingClaim(turn,turns,bodyChars=5500){
  if(turn>=turns)return {kind:'none'}
  const checksum='a'.repeat(64)
  return {kind:'email',email:{mailboxId:'synthetic',messageId:'message-'+turn,checksum},
    evidenceVersion:'synthetic',read:{checksum,boundToRun:true,attachments:[],content:{
      bodyText:turns===3?'Synthetic order':'Synthetic order '+turn+' A'.repeat(bodyChars),truncated:false,nextByteOffset:null,bodyShortened:false,
      headersOmitted:false,linksOmitted:turn===1?2:0,imagesOmitted:0,structuredDataOmitted:0}}}
}
// After two handoffs, send three malformed receipt reads on the same Email.
// Each eight-turn block repeats this pattern. The request omits the
// operation ID, so the real tool refuses before any network request.
function scriptedModel(calls,routing,turns,retry){
  return async req=>{
    const i=++calls.n
    calls.bodies.push(req.request.body.length)
    if(i>turns)throw new Error('scripted model exhausted')
    if(routing&&i>1){
      const body=JSON.parse(req.request.body)
      const tools=[...(body.tools??[]),...(body.input??[]).flatMap(item=>item.tools??[])]
      const names=new Set(tools.map(tool=>tool.name))
      if(!names.has('mcp__cubby__purchase_import'))
        throw Error('Missing import tool after synthetic Email claim '+(i-1))
    }
    const refusal=retry&&i%8>=3&&i%8<=5
    if(retry&&i%8>=4&&i%8<=6){
      const results=JSON.parse(req.request.body).input.filter(item=>item.type==='function_call_output')
      if(!JSON.stringify(results.at(-1)??null).includes('Supply one original operationId'))throw Error('Expected a receipt refusal at '+i)
      calls.refusals++
    }
    const item=refusal
      ?{type:'function_call',id:'fc_'+i,call_id:'call_'+i,name:'mcp__cubby__purchase_import_read',arguments:JSON.stringify({action:'operation_status',input:{}}),status:'completed'}
      :i<turns
      ?{type:'function_call',id:'fc_'+i,call_id:'call_'+i,name:routing?'claim_next_import_work':'tool_search',arguments:JSON.stringify(routing?{}:{query:i===1?'mail purchase':'shipments',limit:3}),status:'completed'}
      :{type:'message',role:'assistant',id:'msg_'+i,content:[{type:'output_text',text:'Done',annotations:[]}],status:'completed'}
    const response={id:'resp_'+i,status:'completed',output:[item],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}
    const events=[{type:'response.created',response:{id:response.id}},{type:'response.output_item.added',output_index:0,item},{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response}]
    return new Response(events.map(o=>'data: '+JSON.stringify(o)+'\\n\\n').join(''),{headers:{'content-type':'text/event-stream'}})
  }
}
export class Probe extends PurchaseImportRunAgent{
  async alarm(){}
  async fetch(req){try{
    const step=new URL(req.url).pathname.slice(1)
    if(step==='base')return Response.json({step})
    if(step==='mcp'){const m=await load('mcp');this.retained=named(m,'createMcpServer')();return Response.json({step})}
    if(step==='mcp-list'){const m=await load('mcp');const list=await named(m,'listMcpToolCatalog')();return Response.json({step,tools:list.tools.length,...await digest(list)})}
    if(step in MODULES){
      const mod=await load(step)
      if(!mod&&step!=='bindings')throw Error('Missing benchmark module: '+step)
      return Response.json({step,absent:mod===null})
    }
    if(step.startsWith('call:')){
      // A real tools/call without a principal: the tool loads its binding,
      // compiles the action and parses its input, then refuses before any
      // handler or database work.
      const [tool,action]=step.slice(5).split('.')
      const m=await load('mcp')
      const body={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:tool,arguments:{action,input:{}},_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{},'io.modelcontextprotocol/clientInfo':{name:'memory-bench',version:'1'}}}}
      const res=await named(m,'handleMcpRequest')(new Request('https://cubby.internal/api/mcp',{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2026-07-28','mcp-method':'tools/call','mcp-name':tool},body:JSON.stringify(body)}),body,{token:'memory-bench',clientId:'memory-bench',scopes:[],extra:{}})
      const text=await res.text()
      if(!res.ok||!text.includes('Authenticated MCP principal is missing'))throw Error('Unexpected tool response: '+text.slice(0,240))
      return Response.json({step,status:res.status,answer:text.slice(0,240)})
    }
    if(step.startsWith('repair:')){
      // The real private repair call. Its tool and Run service graphs load,
      // the action and input parse, then the stub database refuses.
      const m=await load('repair')
      const write=step==='repair:write'
      const generation=crypto.randomUUID()
      const db={}
      const context={db,cachedDb:db,headers:new Headers(),requestHeaders:new Headers(),actorContext:{userId:'synthetic',channel:'mcp',oauthClientId:'synthetic',runId:RUN_ID,agentId:'pi:synthetic',generation},auth:{userId:'synthetic',sessionId:null},currentParty:async()=>null}
      const principal={channel:'mcp',credential:'mcp-token',context,client:null,session:null,responseHeaders:new Headers(),budget:{ms:60000},delegation:{runId:RUN_ID,grantId:'synthetic',generation,scope:'purchase_repair'}}
      const order={orderId:'SYN-1',orderedAt:'2026-01-02',currency:'USD',total:1,lines:[{title:'Synthetic item',quantity:1,amount:1}],payments:[],tender:'single_payment',confidence:'high'}
      const args={action:write?'itemize_purchase':'repair_context',input:write?{requestKey:'bench',purchaseShortcode:'PUR-2345',pageRef:'page_'+'a'.repeat(32),order}:{},_runExecution:{runId:RUN_ID,operationId:'bench',generation}}
      const result=await named(m,write?'writeRepair':'readRepair')(principal,args,new AbortController().signal)
      const text=JSON.stringify(result)
      if(!text.includes('Database handle has no registered runtime'))throw Error('Repair call did not reach its database: '+text.slice(0,600))
      return Response.json({step,answer:text.slice(0,300)})
    }
    if(step==='services'){await this.loadAgentServices();return Response.json({step})}
    const agent=await this.loaded()
    if(step==='attachments'){
      // Distinct, flat base64 strings at the per-original mail limit.
      for(let i=0;i<4;i++){
        const bytes=new Uint8Array(3*1024*1024).fill(i+1)
        agent.attachmentImages.hold({mimeType:'image/png',data:Buffer.from(bytes).toString('base64')})
      }
      if(agent.attachmentImages.size!==4)throw Error('Attachment cache was not populated')
      return Response.json({step,count:agent.attachmentImages.size})
    }
    if(step==='catalog'){const tools=await agent.agentEnv.mcpTools('mail_import');return Response.json({step,tools:tools.length,...await digest(tools)})}
    const traced=step==='long-traced'||step==='retry-traced'
    const retry=step==='retry'||step==='retry-traced'
    const observed=step==='long-observed'
    const long=traced||retry||observed||step==='long'
    if(step==='turn'||step==='routing'||long){
      const routing=step==='routing'||long
      const turns=long?80:3
      let exportsCount=0,exportBytes=0
      // Keep spans local. Measure serialization without retaining an export history.
      if(traced)agent.agentEnv.otlpExporter={async ingest(data){
        exportsCount++
        exportBytes+=new TextEncoder().encode(JSON.stringify(data)).length
        return new Response(null,{status:200})
      }}
      const calls={n:0,bodies:[],refusals:0}
      let recorded=0,usage=0
      if(long)agent.agentEnv.memoryCheckpoint=stage=>{if(stage==='model.recorded')recorded++}
      const generation=crypto.randomUUID()
      agent.agentEnv.services=new Proxy({},{get(_,k){return async()=>{
        if(k==='recordAgentUsage'){usage++;return}
        if(k==='loadScope')return {generation,purpose:'mail_import'}
        if(k==='claimNextWork')return routing?routingClaim(calls.n,turns,observed?100000:5500):{kind:'done'}
        if(k==='updateAgentProgress')return {recorded:true}
      }}})
      agent.agentEnv.modelTurn=scriptedModel(calls,routing,turns,retry)
      await agent.__unsafe_ensureInitialized()
      await agent.dispatch({identity:{runId:new URL(req.url).searchParams.get('id')??RUN_ID,purpose:'mail_import'},operationId:generation,generation,signal:{type:'purchase-import.start_or_resume',attributes:{eventId:generation},body:'synthetic'}})
      if(observed){
        const streamResponse=await agent.onRequest(new Request('http://localhost/stream'))
        if(!streamResponse.ok||!streamResponse.body)throw Error('Failed to open synthetic /stream observer')
        // Hold the SSE reader open without consuming frames to exercise backpressure.
        this.retainedObserver={streamResponse,streamReader:streamResponse.body.getReader()}
      }
      await agent.alarm()
      await new Promise(r=>setTimeout(r,1000))
      if(traced){
        await agent.flushTracing()
        if(!exportsCount)throw Error('No synthetic traces emitted')
      }
      if(calls.n!==turns||agent.readState('last_failure'))throw Error('Synthetic model turn did not complete')
      if(long&&(recorded!==turns||usage!==turns||calls.refusals!==(retry?3*turns/8:0)))throw Error('Unexpected turn accounting '+JSON.stringify({recorded,usage,refusals:calls.refusals}))
      return Response.json({step,isolate:isolate??=crypto.randomUUID(),calls:calls.n,recorded,usage,refusals:calls.refusals,exportsCount,exportBytes,bodies:calls.bodies,failure:agent.readState('last_failure')??null})
    }
    return new Response('unknown step '+step,{status:404})
  }catch(e){return new Response(String(e?.stack??e),{status:500})}}
}
export default {async fetch(req,env){
  if(new URL(req.url).pathname==='/pair'){
    const results=await Promise.all([RUN_ID,crypto.randomUUID()].map(async id=>{
      const res=await env.DO.getByName('import-run:'+id).fetch('http://localhost/turn?id='+id)
      if(!res.ok)throw Error(await res.text())
      return res.json()
    }))
    if(results.some(r=>r.isolate!==results[0].isolate||r.calls!==3||r.failure))throw Error('Pair did not complete in one isolate')
    return Response.json(results)
  }
  return env.DO.getByName('import-run:'+RUN_ID).fetch(req)
}}
`;
}

type MiniflareModule = typeof import("miniflare");
type WorkerManifest = Extract<
  NonNullable<
    NonNullable<
      ConstructorParameters<MiniflareModule["Miniflare"]>[0]["workers"]
    >[number]["config"]
  >["manifest"],
  { mainModule: string }
>;

interface WorkerConfig {
  compatibilityDate: string;
  compatibilityFlags: string[];
  manifest: WorkerManifest & { type?: string };
}

/** V8 holds a source with any code point above U+00FF as a two-byte string. */
function hasTwoByteCodePoint(source: string): boolean {
  for (let index = 0; index < source.length; index++)
    if (source.charCodeAt(index) > 0xff) return true;
  return false;
}

function loadWorker(workerDir: string) {
  const configPath = path.join(workerDir, "worker.config.json");
  const bundleDir = path.join(workerDir, "bundle");
  if (!existsSync(configPath))
    throw new Error(
      `${configPath} is missing; run \`pnpm --dir apps/web run build:cf\` first.`,
    );
  const config: WorkerConfig = JSON.parse(readFileSync(configPath, "utf8"));
  const modules = config.manifest.modules;
  for (const [file, module] of Object.entries(modules))
    module.contents =
      module.type === "esm"
        ? readFileSync(path.join(bundleDir, file), "utf8")
        : new Uint8Array(readFileSync(path.join(bundleDir, file)));
  const initAliases = Object.fromEntries(
    Object.entries(MODULES).map(([step, target]: [string, ModuleTarget]) => {
      if (!target.init) return [step, null];
      const source = modules[target.file]?.contents;
      // A module a refactor removed from the Worker reports as absent.
      if (typeof source !== "string") return [step, null];
      const alias = exportAliases(source).get(target.init);
      // An unwrapped module evaluates on import; no initializer to call.
      return [step, alias ?? null];
    }),
  );
  delete config.manifest.type;
  config.manifest.mainModule = "memory-bench-probe.js";
  modules["memory-bench-probe.js"] = {
    type: "esm",
    contents: probeSource(initAliases),
  };
  let bytes = 0;
  let twoByte = 0;
  for (const module of Object.values(modules))
    if (typeof module.contents === "string") {
      bytes += module.contents.length;
      if (hasTwoByteCodePoint(module.contents)) twoByte++;
    }
  return {
    config,
    stats: { modules: Object.keys(modules).length, bytes, twoByte },
  };
}

interface CaseResult {
  readonly name: string;
  readonly steps: readonly string[];
  readonly ok: boolean;
  readonly responses: readonly string[];
  readonly beforeGcUsedSize: number;
  readonly usedSize: number;
  readonly totalSize: number;
  readonly backingStorageSize: number;
  readonly ms: number;
}

async function runCase(
  { Miniflare, Response: MiniflareResponse }: MiniflareModule,
  config: WorkerConfig,
  name: string,
  steps: readonly string[],
): Promise<CaseResult> {
  const started = performance.now();
  const mf = new Miniflare({
    cf: false,
    host: "127.0.0.1",
    port: 0,
    inspectorPort: 0,
    workers: [
      {
        // The build output's own Worker config shape (`writeWorkerConfig`).
        config: {
          name: "memory-bench",
          compatibilityDate: config.compatibilityDate,
          compatibilityFlags: config.compatibilityFlags,
          manifest: config.manifest,
          env: {
            R2_PUBLIC_URL: { type: "text", value: "https://example.test" },
            R2_BUCKET_NAME: { type: "text", value: "memory-bench" },
            BETTER_AUTH_SECRET: {
              type: "text",
              value: "memory-bench-synthetic",
            },
            DO: {
              type: "durable-object",
              worker: "memory-bench",
              exportName: "Probe",
            },
          },
          exports: { Probe: { type: "durable-object", storage: "sqlite" } },
        },
        dev: {
          outboundService: {
            type: "fetcher",
            handler: () => new MiniflareResponse("blocked", { status: 403 }),
          },
        },
      },
    ],
  });
  try {
    await mf.ready;
    const responses: string[] = [];
    let ok = true;
    for (const step of steps) {
      const response = await mf.dispatchFetch(`http://localhost/${step}`);
      const text = await response.text();
      responses.push(`${step} ${response.status} ${text.slice(0, 300)}`);
      if (!response.ok) {
        ok = false;
        break;
      }
    }
    const heap = await measureHeap(await mf.getInspectorURL());
    return {
      name,
      steps,
      ok,
      responses,
      ...heap,
      ms: Math.round(performance.now() - started),
    };
  } finally {
    await mf.dispose();
  }
}

/** Late attach: the inspector session itself retains nothing measured before it. */
async function measureHeap(inspector: URL) {
  const base = new URL(inspector);
  base.protocol = "http:";
  const targets: { title: string; webSocketDebuggerUrl: string }[] = await (
    await fetch(new URL("/json/list", base))
  ).json();
  const target = targets.find((entry) => entry.title.includes("memory-bench"));
  if (!target) throw new Error("memory-bench inspector target not found");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let id = 0;
  const heapUsage = z.object({
    usedSize: z.number().nonnegative(),
    totalSize: z.number().nonnegative(),
    backingStorageSize: z.number().nonnegative().optional(),
  });
  const reply = z.object({
    id: z.number(),
    result: z.unknown(),
    error: z.unknown(),
  });
  type Reply = z.infer<typeof reply>;
  const waiting = new Map<number, (response: Reply | Error) => void>();
  socket.addEventListener("message", (event) => {
    // Snapshots emit many large notifications without a request ID.
    const message = reply.safeParse(JSON.parse(String(event.data)));
    if (message.success) waiting.get(message.data.id)?.(message.data);
  });
  for (const event of ["close", "error"] as const) {
    socket.addEventListener(event, () => {
      for (const complete of waiting.values()) {
        complete(new Error(`Memory inspector WebSocket ${event}`));
      }
    });
  }
  const call = (method: string, params = {}) =>
    new Promise<unknown>((resolve, reject) => {
      const requestId = ++id;
      const complete = (response: Reply | Error) => {
        clearTimeout(timer);
        waiting.delete(requestId);
        if (response instanceof Error) reject(response);
        else if (response.error !== undefined)
          reject(
            new Error(`${method} failed: ${JSON.stringify(response.error)}`),
          );
        else resolve(response.result);
      };
      const timer = setTimeout(
        () => complete(new Error(`${method} timed out`)),
        60_000,
      );
      waiting.set(requestId, complete);
      try {
        socket.send(JSON.stringify({ id: requestId, method, params }));
      } catch (error) {
        complete(new Error(`Could not send ${method}`, { cause: error }));
      }
    });
  try {
    await call("Runtime.enable");
    await call("HeapProfiler.enable");
    const beforeGc = heapUsage.parse(await call("Runtime.getHeapUsage"));
    // workerd's inspector never answers `HeapProfiler.collectGarbage`; a heap
    // snapshot runs a full GC first. Its chunks are discarded unread.
    await call("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
    const usage = heapUsage.parse(await call("Runtime.getHeapUsage"));
    return {
      beforeGcUsedSize: beforeGc.usedSize,
      usedSize: usage.usedSize,
      totalSize: usage.totalSize,
      backingStorageSize: usage.backingStorageSize ?? 0,
    };
  } finally {
    socket.close();
  }
}

const MiB = 1024 * 1024;
const mib = (bytes: number) => Math.round((bytes / MiB) * 10) / 10;
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

async function main() {
  const { values } = parseArgs({
    options: {
      bundle: { type: "string", default: defaultWorkerDir },
      cases: { type: "string" },
      steps: { type: "string" },
      runs: { type: "string", default: "1" },
      json: { type: "string" },
      budget: { type: "string", multiple: true, default: [] },
      verbose: { type: "boolean", default: false },
    },
  });
  const selected: [string, string[]][] = values.steps
    ? [["custom", values.steps.split(",")]]
    : (values.cases?.split(",") ?? DEFAULT_CASES).map((name) => {
        const steps = CASES[name];
        if (!steps) throw new Error(`Unknown case ${name}`);
        return [name, steps.split(",")];
      });
  const runs = Number(values.runs);
  if (!Number.isSafeInteger(runs) || runs < 1)
    throw new Error("--runs must be a positive safe integer");
  const budgets = values.budget.map((entry) => {
    const [name, rawLimit, extra] = entry.split("=");
    const limit = Number(rawLimit);
    if (
      !name ||
      !rawLimit?.trim() ||
      extra !== undefined ||
      !Number.isFinite(limit) ||
      limit < 0
    )
      throw new Error(
        `Invalid --budget "${entry}"; expected case=nonnegativeMiB`,
      );
    if (!selected.some(([selectedName]) => selectedName === name))
      throw new Error(`budget names unmeasured case ${name}`);
    return { name, limit };
  });
  const { config, stats } = loadWorker(path.resolve(values.bundle));
  const miniflare = await import("miniflare");
  console.log(
    `bundle ${values.bundle}: ${stats.modules} modules, ${mib(stats.bytes)} Mi chars, ${stats.twoByte} with code points above U+00FF`,
  );
  const results: Record<string, CaseResult[]> = {};
  for (let run = 0; run < runs; run++)
    for (const [name, steps] of selected) {
      const result = await runCase(miniflare, config, name, steps);
      (results[name] ??= []).push(result);
      if (values.verbose || !result.ok)
        for (const line of result.responses) console.log(`  ${line}`);
    }
  const summary = Object.entries(results).map(([name, samples]) => ({
    case: name,
    ok: samples.every((sample) => sample.ok),
    usedMiB: mib(median(samples.map((sample) => sample.usedSize))),
    minMiB: mib(Math.min(...samples.map((sample) => sample.usedSize))),
    maxMiB: mib(Math.max(...samples.map((sample) => sample.usedSize))),
    beforeGcMiB: mib(median(samples.map((sample) => sample.beforeGcUsedSize))),
    backingMiB: mib(median(samples.map((sample) => sample.backingStorageSize))),
    ms: median(samples.map((sample) => sample.ms)),
  }));
  console.table(summary);
  if (values.json)
    writeFileSync(
      values.json,
      JSON.stringify(
        { bundle: values.bundle, stats, summary, results },
        null,
        2,
      ),
    );
  const failures = [
    ...summary.filter((row) => !row.ok).map((row) => `${row.case} failed`),
    ...budgets.flatMap(({ name, limit }) => {
      const row = summary.find((candidate) => candidate.case === name);
      if (!row) throw new Error(`budget names unmeasured case ${name}`);
      return row.usedMiB > limit
        ? [`${name} retained ${row.usedMiB} MiB, budget ${limit} MiB`]
        : [];
    }),
  ];
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  }
}

await main();
