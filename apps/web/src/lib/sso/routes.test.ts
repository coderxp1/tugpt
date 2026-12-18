import {beforeEach,it,expect,vi} from 'vitest';
const mock=vi.hoisted(()=>({control:vi.fn(),verify:vi.fn(),load:vi.fn()}));
vi.mock('./core',async()=>({...await vi.importActual('./core'),control:mock.control,verifyCanonical:mock.verify,loadSession:mock.load}));
import {handoff,options,complete,revoke,logout,sessionInfo} from './routes';
import {opaque,SsoError,TICKET_COOKIE,SESSION_COOKIE} from './core';
import {DESKTOP_COOKIE} from '@/lib/auth/desktop';
const dash='https://dashboard.tugpt.pro',site='https://tugpt.pro';
const ingress={host:'dashboard.tugpt.pro','x-forwarded-proto':'https'};
function request(path='/api/auth/handoff',body:unknown={access_token:'synthetic'},headers:Record<string,string>={}){return new Request(dash+path,{method:'POST',headers:{...ingress,origin:site,'content-type':'application/json',...headers},body:JSON.stringify(body)});}
beforeEach(()=>{vi.resetAllMocks();mock.control.mockResolvedValue(true);mock.verify.mockResolvedValue({subject:'11111111-1111-4111-8111-111111111111',auth_session:'22222222-2222-4222-8222-222222222222',iat:1,exp:9999999999});});
it('handoff emits only fixed completion URL and host-only ticket, never token',async()=>{const r=await handoff(request());expect(r.status).toBe(200);expect(await r.text()).not.toContain('synthetic');expect(r.headers.get('set-cookie')).toContain(TICKET_COOKIE);expect(r.headers.get('access-control-allow-origin')).toBe(site);expect(r.headers.get('cache-control')).toBe('no-store');});
for(const body of [{access_token:'x',refresh_token:'forbidden'},{access_token:'x',user_id:'forged'},{access_token:'x',role:'owner'},{sub:'forged'},null])it('rejects extra/forged body identity fields',async()=>{const r=await handoff(request(undefined,body));expect(r.status).toBe(400);expect(mock.verify).not.toHaveBeenCalled();});
for(const headers of [{origin:'https://evil.invalid'},{origin:''},{'sec-fetch-site':'cross-site'}] as Record<string,string>[])it('denies CSRF before validation',async()=>{expect((await handoff(request(undefined,undefined,headers))).status).toBe(403);expect(mock.verify).not.toHaveBeenCalled();});
it('rejects identity query fields and non-JSON',async()=>{expect((await handoff(request('/api/auth/handoff?sub=forged'))).status).toBe(400);expect((await handoff(request(undefined,undefined,{'content-type':'text/plain'}))).status).toBe(415);});
it('shared rate limiter fails closed before Auth work',async()=>{mock.control.mockResolvedValue(false);expect((await handoff(request())).status).toBe(429);expect(mock.verify).not.toHaveBeenCalled();});
it('preflight only permits exact origin, POST, content-type',()=>{expect(options(new Request(dash+'/api/auth/handoff',{method:'OPTIONS',headers:{...ingress,origin:site,'access-control-request-method':'POST','access-control-request-headers':'content-type'}})).status).toBe(204);expect(options(new Request(dash+'/api/auth/handoff',{method:'OPTIONS',headers:{...ingress,origin:site,'access-control-request-method':'DELETE'}})).status).toBe(403);});
it('completion atomically consumes hash and sets independent session',async()=>{mock.control.mockResolvedValue({expires_at:new Date(Date.now()+800000).toISOString()});const r=await complete(new Request(dash+'/auth/complete',{headers:{...ingress,cookie:TICKET_COOKIE+'='+opaque()}}));expect(r.status).toBe(303);expect(r.headers.get('location')).toBe('/workspace');expect(r.headers.get('set-cookie')).toContain(SESSION_COOKIE);expect(mock.control).toHaveBeenCalledWith('consume_ticket',expect.objectContaining({p_ticket_hash:expect.stringMatching(/^[a-f0-9]{64}$/),p_session_hash:expect.stringMatching(/^[a-f0-9]{64}$/)}));});
it('missing/replayed ticket is denied',async()=>{mock.control.mockResolvedValue(null);expect((await complete(new Request(dash+'/auth/complete',{headers:ingress}))).status).toBe(401);expect((await complete(new Request(dash+'/auth/complete',{headers:{...ingress,cookie:TICKET_COOKIE+'='+opaque()}}))).status).toBe(401);});
it('completion with a pending desktop state resumes desktop sign-in, same session issuance',async()=>{mock.control.mockResolvedValue({expires_at:new Date(Date.now()+800000).toISOString()});const r=await complete(new Request(dash+'/auth/complete',{headers:{...ingress,cookie:TICKET_COOKIE+'='+opaque()+'; '+DESKTOP_COOKIE+'='+opaque()}}));expect(r.status).toBe(303);expect(r.headers.get('location')).toBe('/auth/desktop');expect(r.headers.get('set-cookie')).toContain(SESSION_COOKIE);});
it('a malformed desktop cookie does not divert completion',async()=>{mock.control.mockResolvedValue({expires_at:new Date(Date.now()+800000).toISOString()});const r=await complete(new Request(dash+'/auth/complete',{headers:{...ingress,cookie:TICKET_COOKIE+'='+opaque()+'; '+DESKTOP_COOKIE+'=not-a-state'}}));expect(r.status).toBe(303);expect(r.headers.get('location')).toBe('/workspace');});
it('logout needs Dashboard origin and CSRF header',async()=>{expect((await logout(request('/api/auth/logout'))).status).toBe(403);expect((await logout(request('/api/auth/logout',{}, {origin:dash}))).status).toBe(403);expect((await logout(request('/api/auth/logout',{}, {origin:dash,'x-tugpt-csrf':'1'}))).status).toBe(200);});
it('website revoke derives subject and sid only from verified identity',async()=>{expect((await revoke(request('/api/auth/revoke'))).status).toBe(200);expect(mock.control).toHaveBeenCalledWith('revoke_auth_session',{p_subject:'11111111-1111-4111-8111-111111111111',p_auth_session:'22222222-2222-4222-8222-222222222222'});});
it('session info exposes no identity assertion',async()=>{mock.load.mockResolvedValue({expires_at:'test',mapped:true,hash:'secret',subject:'secret'});const r=await sessionInfo(new Request(dash+'/api/auth/session'));expect(await r.json()).toEqual({authenticated:true,expires_at:'test',mapped:true});});
it('handoff and completion bind to the configured staging origins',async()=>{
 vi.stubEnv('TUGPT_SITE_ORIGIN','https://staging.tugpt.pro');vi.stubEnv('TUGPT_DASHBOARD_ORIGIN','https://staging.tugpt.pro');
 try{
  const stagingIngress={host:'staging.tugpt.pro','x-forwarded-proto':'https'};
  const r=await handoff(new Request('https://staging.tugpt.pro/api/auth/handoff',{method:'POST',headers:{...stagingIngress,origin:'https://staging.tugpt.pro','content-type':'application/json'},body:JSON.stringify({access_token:'synthetic'})}));
  expect(r.status).toBe(200);expect(r.headers.get('access-control-allow-origin')).toBe('https://staging.tugpt.pro');
  expect((await r.json()).complete_url).toBe('https://staging.tugpt.pro/auth/complete');
  mock.control.mockResolvedValue({expires_at:new Date(Date.now()+800000).toISOString()});
  const c=await complete(new Request('https://staging.tugpt.pro/auth/complete',{headers:{...stagingIngress,cookie:TICKET_COOKIE+'='+opaque()}}));
  expect(c.status).toBe(303);expect(c.headers.get('location')).toBe('/workspace');
  // The production host is no longer this deployment's dashboard origin.
  expect((await handoff(request())).status).toBe(403);
 }finally{vi.unstubAllEnvs();}
});
const stagingAuthEnv=()=>{vi.stubEnv('TUGPT_AUTH_ENVIRONMENT','nonproduction');vi.stubEnv('TUGPT_NONPROD_PROJECT_REF','andyyuwynkwivuwuhxab');vi.stubEnv('TUGPT_CANONICAL_AUTH_URL','https://andyyuwynkwivuwuhxab.supabase.co');};
const bindingCalls=()=>mock.control.mock.calls.filter(c=>c[0]==='ensure_self_binding');
it('handoff creates the scoped self-binding from the verified identity, after ticket issuance',async()=>{
 stagingAuthEnv();
 try{
  const r=await handoff(request());expect(r.status).toBe(200);
  expect(bindingCalls()).toEqual([['ensure_self_binding',{p_subject:'11111111-1111-4111-8111-111111111111',p_issuer:'https://andyyuwynkwivuwuhxab.supabase.co/auth/v1'}]]);
  const order=mock.control.mock.calls.map(c=>c[0]);
  expect(order.indexOf('ensure_self_binding')).toBeGreaterThan(order.indexOf('issue_verified_ticket'));
 }finally{vi.unstubAllEnvs();}
});
it('repeat handoffs replay the identical binding request (idempotency is enforced in the RPC)',async()=>{
 stagingAuthEnv();
 try{
  expect((await handoff(request())).status).toBe(200);
  expect((await handoff(request())).status).toBe(200);
  expect(bindingCalls()).toHaveLength(2);
  expect(bindingCalls()[0]).toEqual(bindingCalls()[1]);
 }finally{vi.unstubAllEnvs();}
});
it('production configuration performs no self-binding',async()=>{
 vi.stubEnv('TUGPT_AUTH_ENVIRONMENT','production');vi.stubEnv('TUGPT_NONPROD_PROJECT_REF','andyyuwynkwivuwuhxab');vi.stubEnv('TUGPT_CANONICAL_AUTH_URL','https://andyyuwynkwivuwuhxab.supabase.co');
 try{
  expect((await handoff(request())).status).toBe(200);
  expect(bindingCalls()).toEqual([]);
 }finally{vi.unstubAllEnvs();}
});
it('the production project ref performs no self-binding even under the non-production flag',async()=>{
 vi.stubEnv('TUGPT_AUTH_ENVIRONMENT','nonproduction');vi.stubEnv('TUGPT_NONPROD_PROJECT_REF','rbiumegrwtavmljxbknp');vi.stubEnv('TUGPT_CANONICAL_AUTH_URL','https://rbiumegrwtavmljxbknp.supabase.co');
 try{
  expect((await handoff(request())).status).toBe(200);
  expect(bindingCalls()).toEqual([]);
 }finally{vi.unstubAllEnvs();}
});
it('a rejected identity creates no binding',async()=>{
 stagingAuthEnv();
 try{
  mock.verify.mockRejectedValue(new SsoError(401,'identity_invalid'));
  expect((await handoff(request())).status).toBe(401);
  expect(bindingCalls()).toEqual([]);
  expect(mock.control.mock.calls.map(c=>c[0])).not.toContain('issue_verified_ticket');
 }finally{vi.unstubAllEnvs();}
});
it('a binding store failure fails the handoff closed and transmits no ticket',async()=>{
 stagingAuthEnv();
 try{
  mock.control.mockImplementation(async(fn:string)=>{if(fn==='ensure_self_binding')throw new Error('store down');return true;});
  const r=await handoff(request());
  expect(r.status).toBe(503);
  expect(r.headers.get('set-cookie') ?? '').not.toContain(TICKET_COOKIE);
 }finally{vi.unstubAllEnvs();}
});
