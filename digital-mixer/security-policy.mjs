import { timingSafeEqual } from "node:crypto";
export function allowedLocalHost(h,p){const v=String(h||"").trim().toLowerCase();return v==="127.0.0.1:"+p||v==="localhost:"+p;}
export function allowedLocalOrigin(o,p){const v=String(o||"").trim().toLowerCase();return !v||v==="http://127.0.0.1:"+p||v==="http://localhost:"+p;}
export function matchesBootToken(c,e){const a=Buffer.from(String(c||""),"utf8"),b=Buffer.from(String(e||""),"utf8");return a.length>0&&a.length===b.length&&timingSafeEqual(a,b);}
export function sessionCookie(t){return "phaseshift_session="+t+"; Path=/; HttpOnly; SameSite=Strict";}
