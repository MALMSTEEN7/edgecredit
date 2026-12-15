const crypto = require('crypto');
function b32(s){const A='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';let bits=0,v=0;const o=[];for(const c of s.replace(/=+$/,'')){v=(v<<5)|A.indexOf(c);bits+=5;if(bits>=8){o.push((v>>>(bits-8))&255);bits-=8}}return Buffer.from(o)}
function totp(secret,now=Date.now()){const step=Math.floor(now/30000);const buf=Buffer.alloc(8);buf.writeUInt32BE(step,4);const h=crypto.createHmac('sha1',b32(secret)).update(buf).digest();const off=h[19]&15;return String(((h[off]&127)<<24|h[off+1]<<16|h[off+2]<<8|h[off+3])%1e6).padStart(6,'0')}
module.exports={totp};
