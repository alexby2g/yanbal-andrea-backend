import {randomBytes,createHmac,createCipheriv,createDecipheriv,hkdfSync,timingSafeEqual} from 'node:crypto';
const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(buf){let acc=0,bits=0,out='';for(const b of buf){acc=(acc<<8)|b;bits+=8;while(bits>=5){bits-=5;out+=alphabet[(acc>>>bits)&31];}}if(bits)out+=alphabet[(acc<<(5-bits))&31];return out;}
export function decode32(s){let acc=0,bits=0,out=[];for(const c of s){const v=alphabet.indexOf(c);if(v<0)throw Error('Invalid base32');acc=(acc<<5)|v;bits+=5;if(bits>=8){bits-=8;out.push((acc>>>bits)&255);}}return Buffer.from(out);}
export const newSecret=()=>base32(randomBytes(20));
export function totp(secret,step){const b=Buffer.alloc(8);b.writeBigUInt64BE(BigInt(step));const h=createHmac('sha1',decode32(secret)).update(b).digest(),o=h[h.length-1]&15;return String((h.readUInt32BE(o)&0x7fffffff)%1000000).padStart(6,'0');}
export function matchStep(secret,code,last=-1,now=Date.now()){if(!/^\d{6}$/.test(code||''))return null;const s=Math.floor(now/30000);for(const step of [s,s-1,s+1])if(step>Number(last)&&timingSafeEqual(Buffer.from(totp(secret,step)),Buffer.from(code)))return step;return null;}
export function securityCrypto(master){const key=info=>Buffer.from(hkdfSync('sha256',Buffer.from(master),Buffer.from('yanbal-andrea-security-v1'),Buffer.from(info),32));const enc=key('totp-encryption'),rec=key('recovery-hmac');
 const seal=s=>{const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',enc,iv);return [iv,Buffer.concat([c.update(s,'utf8'),c.final()]),c.getAuthTag()].map(b=>b.toString('base64url')).join('.');};
 const open=s=>{const [iv,body,tag]=s.split('.').map(x=>Buffer.from(x,'base64url'));const c=createDecipheriv('aes-256-gcm',enc,iv);c.setAuthTag(tag);return Buffer.concat([c.update(body),c.final()]).toString('utf8');};
 const digest=s=>createHmac('sha256',rec).update(String(s).toUpperCase().replace(/[\s-]/g,'')).digest('hex');
 const recovery=()=>Array.from({length:10},()=>{const x=randomBytes(8).toString('hex').toUpperCase();return x.match(/.{4}/g).join('-');});
 return {seal,open,digest,recovery};
}
