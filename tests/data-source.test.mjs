import test from 'node:test';
import assert from 'node:assert/strict';
import { configureDataRuntime, invalidateDataQuery, invokeDataRequest, subscribeDataRuntime, createRestClient } from '../data-source/index.js';

const operations=[
  {operationId:'listDatabases',method:'GET',path:'/',parameters:[]},
  {operationId:'listTables',method:'GET',path:'/{db}',parameters:[{name:'db',in:'path',required:true,schema:{type:'string'}}]},
  {operationId:'listRows',method:'GET',path:'/{db}/{table}',parameters:[{name:'db',in:'path',required:true,schema:{type:'string'}},{name:'table',in:'path',required:true,schema:{type:'string'}},{name:'limit',in:'query',required:false,schema:{type:'integer'}}]},
  {operationId:'getSchema',method:'GET',path:'/{db}/{table}/schema',parameters:[{name:'db',in:'path',required:true,schema:{type:'string'}},{name:'table',in:'path',required:true,schema:{type:'string'}}]},
  {operationId:'getRow',method:'GET',path:'/{db}/{table}/{id}',parameters:[{name:'db',in:'path',required:true,schema:{type:'string'}},{name:'table',in:'path',required:true,schema:{type:'string'}},{name:'id',in:'path',required:true,schema:{type:'string'}}]},
  {operationId:'updateRow',method:'PATCH',path:'/{db}/{table}/{id}',parameters:[{name:'db',in:'path',required:true,schema:{type:'string'}},{name:'table',in:'path',required:true,schema:{type:'string'}},{name:'id',in:'path',required:true,schema:{type:'string'}}],requestBody:{required:true,contentTypes:['application/json']}}
];

test('runtime caches GETs and deduplicates in-flight requests',async()=>{
  let calls=0,resolve;const client={invoke:(_operation,args)=>{calls++;assert.deepEqual(args.path,{db:'app',table:'rows'});assert.deepEqual(args.query,{limit:5});return new Promise(done=>{resolve=done;});}};
  configureDataRuntime({operations,client});
  const first=invokeDataRequest('listRows',{db:'app',table:'rows',limit:'5'});const second=invokeDataRequest('listRows',{db:'app',table:'rows',limit:'5'});
  assert.equal(first,second);assert.equal(calls,1);resolve([{id:1}]);assert.deepEqual(await first,[{id:1}]);assert.deepEqual(invokeDataRequest('listRows',{db:'app',table:'rows',limit:'5'}),[{id:1}]);assert.equal(calls,1);
});

test('successful mutations invalidate the resource and direct collection only',()=>{
  const calls=new Map();
  const client={invoke:operation=>{calls.set(operation.operationId,(calls.get(operation.operationId)||0)+1);return operation.method==='GET'?{operationId:operation.operationId,version:calls.get(operation.operationId)}:{ok:true};}};
  configureDataRuntime({operations,client});

  invokeDataRequest('listDatabases');
  invokeDataRequest('listTables',{db:'app'});
  invokeDataRequest('listRows',{db:'app',table:'mysql_compat'});
  invokeDataRequest('getSchema',{db:'app',table:'mysql_compat'});
  invokeDataRequest('getRow',{db:'app',table:'mysql_compat',id:'2'});

  invokeDataRequest('updateRow',{db:'app',table:'mysql_compat',id:'2'},{body:{name:'edited'}});

  invokeDataRequest('listDatabases');
  invokeDataRequest('listTables',{db:'app'});
  invokeDataRequest('listRows',{db:'app',table:'mysql_compat'});
  invokeDataRequest('getSchema',{db:'app',table:'mysql_compat'});
  invokeDataRequest('getRow',{db:'app',table:'mysql_compat',id:'2'});

  assert.deepEqual(Object.fromEntries(calls),{
    listDatabases:1,
    listTables:1,
    listRows:2,
    getSchema:1,
    getRow:2,
    updateRow:1
  });
});

test('runtime subscriptions expose scoped mutation invalidation',()=>{
  const events=[];configureDataRuntime({operations,client:{invoke:operation=>operation.method==='GET'?[]:{ok:true}}});const unsubscribe=subscribeDataRuntime(event=>events.push(event));invokeDataRequest('listRows',{db:'app',table:'rows'});invokeDataRequest('updateRow',{db:'app',table:'rows',id:'1'},{body:{}});unsubscribe();const invalidate=events.find(event=>event.type==='invalidate'&&event.reason==='updateRow');assert.equal(invalidate?.scoped,true);assert.equal(invalidate?.operation?.operationId,'updateRow');assert.deepEqual(invalidate?.args,{path:{db:'app',table:'rows',id:'1'}});
});

test('query invalidation uses resolved parameters, headers, client and scope', async () => {
  let calls = 0;
  const client = { invoke:() => ++calls };
  const otherClient = { invoke:() => ++calls };
  const jobs = configureDataRuntime({ operations, client, scope:'query-test' });
  const other = configureDataRuntime({ operations, client, scope:'query-other' });
  const values = { db:'app', table:'rows', limit:'5' };
  const headers = { 'X-View':'compact' };
  const events = [];
  const unsubscribe = jobs.subscribe(event => events.push(event.type), {
    query:() => ({ operationId:'listRows', values, headers })
  });
  const broadEvents = [];
  const unsubscribeBroad = jobs.subscribe(event => broadEvents.push(event.type));
  const invoke = options => jobs.invoke('listRows', values, { headers, ...options });
  assert.equal(invoke(), 1);
  assert.equal(invoke({ headers:{} }), 2);
  assert.equal(invoke({ client:otherClient }), 3);
  assert.equal(other.invoke('listRows', values, { headers }), 4);
  await Promise.resolve();
  events.length = broadEvents.length = 0;

  invalidateDataQuery('listRows', { ...values, limit:5 }, { scope:'query-test', headers });
  assert.deepEqual(events, ['invalidate-query']);
  assert.deepEqual(broadEvents, []);
  assert.equal(invoke(), 5);
  assert.equal(invoke({ headers:{} }), 2);
  assert.equal(invoke({ client:otherClient }), 3);
  assert.equal(other.invoke('listRows', values, { headers }), 4);
  assert.throws(() => jobs.invalidateQuery('updateRow', { ...values, id:1 }), /GET\/HEAD/);

  jobs.invalidate({ clear:true });
  assert.equal(invoke(), 6);
  assert.equal(invoke({ headers:{} }), 7);
  assert.equal(invoke({ client:otherClient }), 8);
  assert.equal(other.invoke('listRows', values, { headers }), 4);
  unsubscribe();
  unsubscribeBroad();
});

test('query registrations using the same callback unsubscribe independently', () => {
  const runtime = configureDataRuntime({ operations, client:{ invoke:() => [] }, scope:'shared-callback-test' });
  const events = [];
  const callback = event => events.push(event.operationId);
  const unsubscribeFirst = runtime.subscribe(callback, {
    query:() => ({ operationId:'listDatabases' })
  });
  const unsubscribeSecond = runtime.subscribe(callback, {
    query:() => ({ operationId:'listTables', values:{ db:'app' } })
  });

  runtime.invalidateQuery('listDatabases');
  runtime.invalidateQuery('listTables', { db:'app' });
  unsubscribeFirst();
  runtime.invalidateQuery('listDatabases');
  runtime.invalidateQuery('listTables', { db:'app' });
  unsubscribeSecond();
  runtime.invalidateQuery('listTables', { db:'app' });
  assert.deepEqual(events, ['listDatabases', 'listTables', 'listTables']);
});

test('superseded reads settle for their callers without publishing stale results', async () => {
  const pending = [];
  const client = { invoke:() => new Promise((resolve, reject) => pending.push({ resolve, reject })) };
  const runtime = configureDataRuntime({ operations, client, scope:'overlap-test' });
  const events = [];
  const unsubscribe = runtime.subscribe(event => events.push(event.type));
  const initial = runtime.invoke('listDatabases');
  runtime.invalidateQuery('listDatabases');
  const replaced = runtime.invoke('listDatabases');
  assert.equal(runtime.invoke('listDatabases'), replaced);
  runtime.invalidate({ clear:true });
  const current = runtime.invoke('listDatabases');

  pending[2].resolve('current');
  assert.equal(await current, 'current');
  pending[0].resolve('old');
  assert.equal(await initial, 'old');
  pending[1].reject(new Error('late error'));
  await assert.rejects(replaced, /late error/);
  assert.equal(runtime.invoke('listDatabases'), 'current');
  assert.deepEqual(events, ['invalidate', 'query']);
  unsubscribe();
});

test('REST client exposes generic verbs and invoke supports all indexed HTTP methods',async()=>{
  const calls=[];const client=createRestClient({baseUrl:'https://example.test/api',fetch:async(url,init)=>{calls.push({url,init});return{ok:true,status:200,headers:{get:()=> 'application/json'},json:async()=>({ok:true})};}});await client.get('/rows',{query:{limit:2}});await client.patch('/rows/1',{body:{name:'x'}});await client.invoke({operationId:'inspectRows',method:'HEAD',path:'/rows',parameters:[]},{});await client.invoke({operationId:'optionsRows',method:'OPTIONS',path:'/rows',parameters:[]},{});assert.equal(calls[0].url,'https://example.test/api/rows?limit=2');assert.equal(calls[1].init.body,JSON.stringify({name:'x'}));assert.equal(calls[2].init.method,'HEAD');assert.equal(calls[3].init.method,'OPTIONS');
});
