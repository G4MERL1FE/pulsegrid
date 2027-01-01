import test from "node:test";
import assert from "node:assert/strict";
import { allowedLocalHost, allowedLocalOrigin, matchesBootToken, sessionCookie } from "./security-policy.mjs";
test("Host is restricted to loopback and active port",()=>{assert.equal(allowedLocalHost("127.0.0.1:4173",4173),true);assert.equal(allowedLocalHost("localhost:4173",4173),true);assert.equal(allowedLocalHost("evil:4173",4173),false);assert.equal(allowedLocalHost("127.0.0.1:4174",4173),false);});
test("Origin accepts same-origin loopback writes",()=>{assert.equal(allowedLocalOrigin("",4173),true);assert.equal(allowedLocalOrigin("http://127.0.0.1:4173",4173),true);assert.equal(allowedLocalOrigin("http://localhost:4173",4173),true);assert.equal(allowedLocalOrigin("http://evil:4173",4173),false);});
test("boot token exact comparison",()=>{assert.equal(matchesBootToken("abc","abc"),true);assert.equal(matchesBootToken("bad","abc"),false);assert.equal(matchesBootToken("","abc"),false);});
test("session cookie has no persistent expiry",()=>{assert.match(sessionCookie("x"),/HttpOnly/);assert.match(sessionCookie("x"),/SameSite=Strict/);assert.doesNotMatch(sessionCookie("x"),/Max-Age|Expires/i);});
