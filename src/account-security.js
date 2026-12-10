import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import {randomUUID} from 'node:crypto';
import {newSecret,matchStep,securityCrypto} from './security-crypto.js';
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
export function createAccountSecurity({pool,env,verify,dummyHash,error}){
 const crypto=securityCrypto(env.TOTP_ENCRYPTION_KEY||env.JWT_SECRET);
 const audit=(db,id,action,label)=>db.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('account',$1,$2,$3)",[action,String(id||''),label]);
 async function factor(db,u,code){if(!u.totp_cipher)return true;
  code=String(code||'').trim();if(/^\d{6}$/.test(code)){
   const step=matchStep(crypto.open(u.totp_cipher),code,u.totp_last_step);
   if(step===null)return false;
   await db.query('UPDATE admins SET totp_last_step=$1 WHERE id=$2',[step,u.id]);return true;
  }
  if(!/^[A-Fa-f0-9\s-]{16,23}$/.test(code))return false;
  const digest=crypto.digest(code);if(!u.recovery_hashes.includes(digest))return false;
  await db.query('UPDATE admins SET recovery_hashes=array_remove(recovery_hashes,$1) WHERE id=$2',[digest,u.id]);await audit(db,u.id,'recovery_used','Código de recuperación utilizado');return true;
 }
 async function sessionValid(db,u,c){if(!c.sid)return !u.totp_cipher;return (await db.query("SELECT 1 FROM admin_sessions WHERE id=$1 AND admin_id=$2 AND session_version=$3 AND revoked_at IS NULL AND expires_at>now()",[c.sid,u.id,u.session_version])).rowCount===1;}
 async function locked(req,work){const db=await pool.connect();try{await db.query('BEGIN');const u=(await db.query('SELECT * FROM admins WHERE id=$1 FOR UPDATE',[req.admin.sub])).rows[0];if(!u||u.session_version!==(req.admin.ver??0)||!await sessionValid(db,u,req.admin))throw error(401,'Inicia sesión nuevamente.');const result=await work(db,u);await db.query('COMMIT');return result;}catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}}
 const checkPassword=(u,p)=>typeof p==='string'&&p.length<=256&&p.length>0&&verify(p,u.password_hash);
 async function reauth(db,u,b){if(!checkPassword(u,b.password))throw error(400,'Contraseña actual incorrecta.');if(!await factor(db,u,b.code))throw error(400,'Código incorrecto, usado o vencido.');}
 async function revokeAll(db,u){await db.query('UPDATE admins SET session_version=session_version+1 WHERE id=$1',[u.id]);await db.query('UPDATE admin_sessions SET revoked_at=now() WHERE admin_id=$1 AND revoked_at IS NULL',[u.id]);}
 async function login(req,res){
  const email=typeof req.body?.email==='string'?req.body.email.trim().toLowerCase():'',password=req.body?.password;
  if(!email||email.length>254||typeof password!=='string'||!password||password.length>256)throw error(400,'Indica correo y contraseña.');
  const db=await pool.connect();let result;
  try{await db.query('BEGIN');
   const u=(await db.query('SELECT * FROM admins WHERE email=$1 FOR UPDATE',[email])).rows[0];
   const valid=verify(password,u?.password_hash||dummyHash);
   if(!u){result={status:401,error:'Correo, contraseña o código incorrectos.'};}
   else{
    const inWindow=u.login_window&&Date.now()-new Date(u.login_window).getTime()<900000;
    const failures=inWindow?u.login_failures:0;
    if(failures>=10){result={status:429,error:'Demasiados intentos. Intenta nuevamente en 15 minutos.'};}
    else if(valid&&u.totp_cipher&&!String(req.body.code||'').trim()){result={requires_2fa:true};}
    else if(!valid||!await factor(db,u,req.body.code)){
     await db.query('UPDATE admins SET login_failures=$1,login_window=$2 WHERE id=$3',[failures+1,inWindow?u.login_window:new Date(),u.id]);await audit(db,u.id,'login_failed','Intento de acceso rechazado');result={status:401,error:'Correo, contraseña o código incorrectos.'};
    }else{
     const sid=randomUUID(),device=String(req.get('user-agent')||'Navegador desconocido').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,240);
     await db.query('UPDATE admins SET login_failures=0,login_window=NULL WHERE id=$1',[u.id]);
     await db.query("INSERT INTO admin_sessions(id,admin_id,session_version,device,expires_at) VALUES($1,$2,$3,$4,now()+interval '4 hours')",[sid,u.id,u.session_version,device]);
     await db.query("DELETE FROM admin_sessions WHERE admin_id=$1 AND expires_at<now()-interval '90 days'",[u.id]);
     await audit(db,u.id,'login','Inicio de sesión correcto');
     result={token:jwt.sign({sub:String(u.id),ver:u.session_version,sid},env.JWT_SECRET,{algorithm:'HS256',expiresIn:'4h',issuer:'andrea-api',audience:'andrea-admin'})};
    }
   }await db.query('COMMIT');
  }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}
  res.set('Cache-Control','no-store');if(result.status)return res.status(result.status).json({error:result.error});res.json(result);
 }
 function auth(req,res,next){
  let c;try{c=jwt.verify((req.headers.authorization||'').match(/^Bearer (.+)$/)?.[1]||'',env.JWT_SECRET,{algorithms:['HS256'],issuer:'andrea-api',audience:'andrea-admin'});if(!/^[1-9]\d{0,9}$/.test(c.sub||'')||!Number.isInteger(c.ver??0)||c.sid!==undefined&&!uuid(c.sid))throw Error();}catch{return res.status(401).json({error:'Inicia sesión nuevamente.'});}
  pool.query("SELECT a.id,a.session_version,a.totp_cipher IS NOT NULL AS protected,s.id AS sid,s.last_seen FROM admins a LEFT JOIN admin_sessions s ON s.id=$2::uuid AND s.admin_id=a.id AND s.session_version=a.session_version AND s.revoked_at IS NULL AND s.expires_at>now() WHERE a.id=$1",[c.sub,c.sid||null]).then(async({rows:[u]})=>{
   if(!u||u.session_version!==(c.ver??0)||(c.sid?!u.sid:u.protected))return res.status(401).json({error:'Inicia sesión nuevamente.'});
   if(c.sid&&Date.now()-new Date(u.last_seen).getTime()>300000)await pool.query("UPDATE admin_sessions SET last_seen=now() WHERE id=$1 AND last_seen<now()-interval '5 minutes'",[c.sid]);
   req.admin=c;res.set('Cache-Control','no-store');next();
  }).catch(next);
 }
 function register(app,wrap){
  const limit=()=>rateLimit({windowMs:15*60000,limit:8,standardHeaders:true,legacyHeaders:false,message:{error:'Demasiados intentos. Intenta más tarde.'}});
  app.post('/api/auth/login',limit(),wrap(login));
  app.post('/api/auth/logout',auth,wrap(async(req,res)=>{await locked(req,async(db,u)=>{if(req.admin.sid)await db.query('UPDATE admin_sessions SET revoked_at=now() WHERE id=$1 AND admin_id=$2',[req.admin.sid,u.id]);else await revokeAll(db,u);await audit(db,u.id,'logout','Sesión cerrada');});res.json({ok:true});}));
  app.get('/api/admin/security/account',auth,wrap(async(req,res)=>{
   const [a,s]=await Promise.all([pool.query('SELECT totp_cipher IS NOT NULL AS enabled,cardinality(recovery_hashes) AS recovery_remaining FROM admins WHERE id=$1',[req.admin.sub]),pool.query("SELECT id,device,created_at,last_seen,expires_at,revoked_at IS NULL AND expires_at>now() AND session_version=$2 AS active FROM admin_sessions WHERE admin_id=$1 ORDER BY created_at DESC LIMIT 50",[req.admin.sub,req.admin.ver??0])]);
   res.json({...a.rows[0],legacy_session:!req.admin.sid,sessions:s.rows.map(x=>({...x,current:x.id===req.admin.sid}))});
  }));
  app.post('/api/admin/security/totp/setup',auth,limit(),wrap(async(req,res)=>{
   const result=await locked(req,async(db,u)=>{if(u.totp_cipher)throw error(400,'La verificación ya está activada.');if(!checkPassword(u,req.body?.password))throw error(400,'Contraseña actual incorrecta.');const secret=newSecret();await db.query("UPDATE admins SET totp_pending=$1,totp_pending_until=now()+interval '10 minutes' WHERE id=$2",[crypto.seal(secret),u.id]);return {secret,issuer:'Yanbal con Andrea',account:u.email,expires_minutes:10};});res.json(result);
  }));
  app.post('/api/admin/security/totp/confirm',auth,limit(),wrap(async(req,res)=>{
   const result=await locked(req,async(db,u)=>{if(u.totp_cipher||!u.totp_pending||new Date(u.totp_pending_until).getTime()<=Date.now())throw error(400,'La configuración venció. Inicia de nuevo.');if(!checkPassword(u,req.body?.password))throw error(400,'Contraseña actual incorrecta.');const step=matchStep(crypto.open(u.totp_pending),String(req.body?.code||''));if(step===null)throw error(400,'Código incorrecto. Revisa la hora de tu teléfono.');const codes=crypto.recovery();await db.query('UPDATE admins SET totp_cipher=totp_pending,totp_pending=NULL,totp_pending_until=NULL,totp_last_step=$1,recovery_hashes=$2 WHERE id=$3',[step,codes.map(crypto.digest),u.id]);await revokeAll(db,u);await audit(db,u.id,'totp_enabled','Verificación en dos pasos activada; sesiones revocadas');return {recovery_codes:codes};});res.json(result);
  }));
  app.post('/api/admin/security/totp/disable',auth,limit(),wrap(async(req,res)=>{
   await locked(req,async(db,u)=>{if(!u.totp_cipher)throw error(400,'La verificación no está activa.');await reauth(db,u,req.body||{});await db.query("UPDATE admins SET totp_cipher=NULL,totp_pending=NULL,totp_pending_until=NULL,totp_last_step=-1,recovery_hashes=ARRAY[]::text[] WHERE id=$1",[u.id]);await revokeAll(db,u);await audit(db,u.id,'totp_disabled','Verificación desactivada; sesiones revocadas');});res.json({ok:true});
  }));
  app.post('/api/admin/security/totp/recovery',auth,limit(),wrap(async(req,res)=>{
   const result=await locked(req,async(db,u)=>{if(!u.totp_cipher)throw error(400,'Activa primero la verificación.');await reauth(db,u,req.body||{});const codes=crypto.recovery();await db.query('UPDATE admins SET recovery_hashes=$1 WHERE id=$2',[codes.map(crypto.digest),u.id]);await audit(db,u.id,'recovery_rotated','Códigos de recuperación renovados');return {recovery_codes:codes};});res.json(result);
  }));
  app.post('/api/admin/security/sessions/revoke',auth,limit(),wrap(async(req,res)=>{
   const sid=req.body?.id;if(!uuid(sid)||sid===req.admin.sid)throw error(400,'Usa cerrar sesión para el dispositivo actual.');
   await locked(req,async(db,u)=>{const q=await db.query('UPDATE admin_sessions SET revoked_at=now() WHERE id=$1 AND admin_id=$2 AND revoked_at IS NULL RETURNING id',[sid,u.id]);if(!q.rowCount)throw error(404,'Sesión no disponible.');await audit(db,u.id,'session_revoked','Sesión de otro dispositivo revocada');});res.json({ok:true});
  }));
  app.post('/api/admin/security/sessions/all',auth,limit(),wrap(async(req,res)=>{await locked(req,async(db,u)=>{await reauth(db,u,req.body||{});await revokeAll(db,u);await audit(db,u.id,'sessions_revoked','Todas las sesiones revocadas');});res.json({ok:true});}));
 }
 return {auth,register,factor,revokeAll,sessionValid};
}
