# Core data-source

`<data-source>` is the bridge between an OpenAPI operation and component resource context. It is intentionally small at the component level; request construction, caching, deduplication, clients, and invalidation live in the shared Core data runtime.

## Basic read

```html
<data-source request="listUsers">
  <data-table></data-table>
</data-source>
```

`request` must name a GET or HEAD OpenAPI `operationId`. The source resolves the operation from the configured runtime, gathers its parameters, executes it, and provides the response plus response schema to descendants.

A mutation is not put in `request`; use `data-operation` on the control that invokes it.

## Parameters

Operation parameters are authored as flat source attributes/properties. OpenAPI decides whether they belong to the path, query, or headers:

```html
<data-source
  request="listRows"
  db-name=${dbName}
  table-name=${tableName}
  limit="50"
>
  ...
</data-source>
```

For OpenAPI parameters `dbName`, `tableName`, and `limit`, Core maps `db-name` → `dbName` and `table-name` → `tableName`.

Parameter values are coerced using the OpenAPI parameter schema for common primitive types such as integer, number, boolean, and simple comma-separated arrays.

## `select`

Use `select` when an operation response wraps the resource a component actually needs:

```json
{
  "data": [{"id":1,"name":"Ada"}],
  "page": 1
}
```

```html
<data-source request="listUsers" select="data">
  <data-table></data-table>
</data-source>
```

`select` applies the same property path to both the response value and its response schema, so descendants see a matching resource/schema pair.

## Resource context

Each source provides its own resource context to descendants. This context is separate from the shared network cache.

For example, two sources may execute the same operation and share one HTTP request/cache entry while selecting or exposing their result independently.

Typical consumers are:

- `<data-table>` — consumes an array/object resource;
- `<data-form>` — consumes an object and provides an edited copy as nested resource context;
- `<data-label>` — reads a field from current resource context;
- row `data-action` / `data-operation` controls — receive the current row resource.

## Shared runtime and cache

Every data-source connected to the same configured Core runtime shares the GET/HEAD cache.

A query cache key is based on:

```text
client identity
+ operationId
+ resolved path parameters
+ query parameters
+ headers
```

Consequences:

- two matching sources reuse a completed cached value;
- two matching sources started at the same time deduplicate the in-flight request;
- different parameters create different cache entries;
- different client objects create different cache namespaces;
- resource context remains local to each source even when the HTTP value is shared.

The cache is in-memory and runtime-scoped; it is not persistent browser storage.

## Mutations

Put an OpenAPI mutation directly on the action element:

```html
<data-source request="getUser" id=${id}>
  <data-form>
    <button data-operation="updateUser">Save</button>
  </data-form>
</data-source>
```

The nearest data-source is the operation parameter scope. Core resolves mutation parameters in this order:

1. matching source attributes/properties;
2. current resource-context fields.

If the operation declares a request body, Core derives it from current resource context. Inside `data-form`, this is the edited object.

Top-level resource fields that are already declared OpenAPI path/query/header parameters are omitted from the automatically derived request body. For example, an `id` used in `/users/{id}` is not also sent as an editable body field unless the API contract models it there separately.

Before executing a body operation inside `data-form`, Core asks the form to report validity.

## Mutation invalidation

Successful mutations mark affected cached reads stale and notify mounted sources.

For PATCH, PUT, and DELETE of an item resource, Core invalidates the exact resource and its direct collection. For example:

```text
PATCH /users/2
```

invalidates reads for:

```text
/users/2
/users
```

without invalidating unrelated resources.

Other invalidation cases may be broader when Core cannot infer a safe resource relationship.

## Events and state

`<data-source>` exposes useful DOM state/events:

- `loading` attribute while an asynchronous read is pending;
- `error` attribute after a read/operation failure;
- `data-loaded` — `{ resource, schema }`;
- `data-error` — `{ error }`;
- `operation-complete` on the operation trigger after a successful mutation.

`data-loaded`, `data-error`, and `operation-complete` bubble and are composed where appropriate, so host applications can observe them without Core-specific callbacks.

## Refresh

Call `element.refresh()` on a connected source to invalidate its current
GET/HEAD query. Connected sources with that cache key reload together and share
one replacement request, even if they use different `select` values. A
disconnected element's `refresh()` has no effect.

Use `invalidateDataQuery(operationId, values?, options?)` from
`metaproject/data-source` (or the generated host `/components/index.js`) to
invalidate a query directly:

```js
import { getDataRuntime, invalidateDataQuery } from 'metaproject/data-source';

invalidateDataQuery('getJob', { id: 42 }, { scope: 'jobs' });
// Equivalent when working with a scoped runtime:
const jobs = getDataRuntime('jobs');
jobs.invalidateQuery('getJob', { id: 42 });
```

Pass the same flat parameter values and optional `scope`, `client`, and
`headers` as for `invokeDataRequest`. Both use the same parameter coercion and
cache key. Scope defaults to `default`, and client defaults to the one configured
for that scope. Unknown operations, writes, missing required parameters, and
missing clients throw. Invalidation returns no value. With no matching
connected source, the next invocation fetches the query. Refresh can retry a
cached error or replace a pending request. The old request can still settle for
its original caller, while the cache and mounted sources use the replacement.

A runtime subscriber can opt in to targeted invalidation with
`subscribeDataRuntime(callback, { scope, query })`. Supply a function that
returns the current `{ operationId, values, client, headers }` descriptor.
The matching callback receives an `invalidate-query` event with `operationId`.
Existing runtime events are delivered as usual.

For explicit scope-wide invalidation, call `jobs.invalidate()`. Call
`jobs.invalidate({ clear: true })` to drop the entire scope cache before
notifying its subscribers.

### Polling a job

The host owns the delay, terminal-state checks, and cleanup. This example
expects a connected source for `getJob` that exposes the job object as its
resource. Call the returned cleanup function when the host view is torn down.

```js
function pollJob(source, delayMs = 2000) {
  let timer;
  const stop = () => {
    clearTimeout(timer);
    source.removeEventListener('data-loaded', schedule);
    source.removeEventListener('data-error', schedule);
  };
  const schedule = event => {
    if (event && event.target !== source) return;
    clearTimeout(timer);
    if (!source.isConnected ||
        ['succeeded', 'failed', 'cancelled'].includes(source.resource?.status)) {
      stop();
      return;
    }
    if (!source.hasAttribute('loading')) {
      timer = setTimeout(() => {
        if (!source.isConnected) {
          stop();
          return;
        }
        if (!source.hasAttribute('loading')) source.refresh();
      }, delayMs);
    }
  };
  source.addEventListener('data-loaded', schedule);
  source.addEventListener('data-error', schedule);
  schedule();
  return stop;
}
```

## Default REST client and OpenAPI servers

Static builds take the default endpoint from the first top-level OpenAPI `servers` entry:

```yaml
servers:
  - url: /api
  - url: https://staging.example.test/api
```

Server variables use their OpenAPI defaults when creating the generated default runtime:

```yaml
servers:
  - url: https://{environment}.example.test/api
    variables:
      environment:
        default: staging
```

The REST client:

- expands OpenAPI path parameters;
- adds query parameters;
- sends declared/request headers;
- serializes JSON request bodies;
- supports URL-encoded and native browser body types;
- reads JSON responses based on `Content-Type`;
- throws `RestClientError` for non-2xx HTTP responses.

The endpoint is deliberately not duplicated in `metaproject.yaml`. Development tooling can select another declared OpenAPI server without changing component source.

## OpenAPI security

Core exposes helpers for interpreting `components.securitySchemes` plus root/operation `security` requirements. They support all OpenAPI Security Scheme Object types:

- `apiKey` in `header`, `query`, or `cookie`;
- `http`, including Basic, Bearer, and arbitrary declared HTTP schemes;
- `oauth2`;
- `openIdConnect`;
- `mutualTLS`.

Security Requirement Object semantics are preserved: alternative objects are OR choices; multiple schemes in one object are required together.

Credentials are not part of the OpenAPI document. OAuth/OpenID Connect access tokens, API keys, passwords, certificates, and private keys are runtime inputs. Core's security helpers convert supplied credentials into request arguments or transport metadata; the hosting environment decides how credentials are acquired and where they are stored.

## Custom client

A host can replace the project client globally after importing the generated runtime:

```js
import {
  configureMetaproject,
  createRestClient
} from '/components/index.js';

const client = createRestClient({
  baseUrl:'/api',
  headers:{ Authorization:'Bearer example-token' }
});

configureMetaproject({ client });
```

For dynamic authentication or application-specific request behavior, supply a custom `fetch` implementation to `createRestClient`, or a client object implementing `invoke(operation, args)`.

An individual source can exceptionally override the project client:

```html
<data-source request="listInvoices" .client=${billingClient}>
  ...
</data-source>
```

Use the shared project client by default so cache sharing and application configuration remain predictable.
