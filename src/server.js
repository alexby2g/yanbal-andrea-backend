import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
const env=process.env;
for(const name of ['DATABASE_URL','JWT_SECRET','ADMIN_EMAIL','ADMIN_PASSWORD','FRONTEND_ORIGINS']) if(!env[name]) throw Error(`Falta ${name}`);
if(env.JWT_SECRET.length<32 || env.ADMIN_PASSWORD.length<12) throw Error('JWT_SECRET mínimo 32 caracteres y ADMIN_PASSWORD mínimo 12.');
const pool=new pg.Pool({connectionString:env.DATABASE_URL,max:5,connectionTimeoutMillis:10000});
const r2Ready=['R2_ACCOUNT_ID','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY','R2_BUCKET','R2_PUBLIC_URL'].every(k=>env[k]);
const r2=r2Ready?new S3Client({region:'auto',endpoint:`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,credentials:{accessKeyId:env.R2_ACCESS_KEY_ID,secretAccessKey:env.R2_SECRET_ACCESS_KEY}}):null;
const app=express(); app.disable('x-powered-by'); if(env.RENDER) app.set('trust proxy',1);
app.use(helmet());
const allowed=env.FRONTEND_ORIGINS.split(',').map(x=>x.trim().replace(/\/$/,''));
app.use(cors({origin:(origin,cb)=>cb(null,!origin||allowed.includes(origin)),methods:['GET','POST','PUT','DELETE','OPTIONS']}));
app.use(express.json({limit:'64kb'}));
const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const error=(status,message)=>Object.assign(new Error(message),{status});
function hash(password,salt=randomBytes(16).toString('hex')){return `${salt}:${scryptSync(password,salt,64).toString('hex')}`;}
function verify(password,stored){const [salt,value]=stored.split(':');const actual=Buffer.from(hash(password,salt).split(':')[1],'hex');const expected=Buffer.from(value,'hex');return actual.length===expected.length&&timingSafeEqual(actual,expected);}
const dummyHash=hash(randomBytes(32).toString('hex'));
function auth(req,res,next){try{const token=(req.headers.authorization||'').match(/^Bearer (.+)$/)?.[1];if(!token)throw Error();req.admin=jwt.verify(token,env.JWT_SECRET,{algorithms:['HS256'],issuer:'andrea-api',audience:'andrea-admin'});next();}catch{res.status(401).json({error:'Inicia sesión nuevamente.'});}}
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1,fields:12,fieldSize:12000}}).single('image');
function imageType(b){if(b.length>8&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return ['png','image/png'];if(b.length>3&&b[0]===255&&b[1]===216&&b[2]===255)return ['jpg','image/jpeg'];if(b.length>12&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP')return ['webp','image/webp'];throw error(400,'Solo imágenes JPG, PNG y WebP válidas.');}
async function saveImage(file){if(!file)return null;if(!r2)throw error(503,'Configura Cloudflare R2 antes de subir imágenes.');const [ext,type]=imageType(file.buffer);const key=`catalog/${randomUUID()}.${ext}`;await r2.send(new PutObjectCommand({Bucket:env.R2_BUCKET,Key:key,Body:file.buffer,ContentType:type,CacheControl:'public, max-age=86400'}));return key;}
async function removeImage(key){if(key&&r2){try{await r2.send(new DeleteObjectCommand({Bucket:env.R2_BUCKET,Key:key}));}catch(e){console.error('No se pudo limpiar objeto R2',key,e.name);}}}
function publicPost(row){const {image_key,...data}=row;return {...data,image_url:image_key&&env.R2_PUBLIC_URL?`${env.R2_PUBLIC_URL.replace(/\/$/,'')}/${image_key}`:null};}
function str(v,max,required=false){if(v===undefined||v===null)v='';if(typeof v!=='string')throw error(400,'Texto inválido.');v=v.trim();if(v.length>max||(required&&!v))throw error(400,`Campo de texto inválido (máximo ${max}).`);return v;}
function money(v){if(v===undefined||v===null||v==='')return null;if(typeof v!=='string'&&typeof v!=='number')throw error(400,'Precio inválido.');if(!/^\d{1,10}(\.\d{1,2})?$/.test(String(v)))throw error(400,'Precio inválido: hasta dos decimales.');return String(v);}
function bool(v){return v===true||v==='true';}
function postData(b){const kind=str(b.kind,20,true);if(!['product','promotion','news'].includes(kind))throw error(400,'Tipo inválido.');const price=money(b.price),old=money(b.old_price);if(old!==null&&(price===null||Number(old)<Number(price)))throw error(400,'El precio anterior debe ser mayor o igual al actual.');return [kind,str(b.title,150,true),str(b.description,10000),str(b.category,80)||'Otros',price,old,bool(b.published),bool(b.featured)];}
function url(v){const s=str(v,1000);if(!s)return '';let u;try{u=new URL(s);}catch{throw error(400,'Enlace inválido.');}if(u.protocol!=='https:')throw error(400,'Utiliza enlaces HTTPS.');return u.href;}
function id(req){if(!/^\d{1,18}$/.test(req.params.id))throw error(400,'ID inválido.');return req.params.id;}
app.get('/api/health',wrap(async(req,res)=>{await pool.query('SELECT 1');res.json({ok:true,storage:r2Ready?'configured':'not configured'});}));
app.get('/api/settings',wrap(async(req,res)=>res.json((await pool.query('SELECT * FROM settings WHERE id=1')).rows[0])));
app.get('/api/posts',wrap(async(req,res)=>res.json((await pool.query('SELECT * FROM posts WHERE published=true ORDER BY featured DESC, created_at DESC LIMIT 500')).rows.map(publicPost))));
app.post('/api/auth/login',rateLimit({windowMs:15*60*1000,limit:8,standardHeaders:true,legacyHeaders:false,message:{error:'Demasiados intentos. Intenta más tarde.'}}),wrap(async(req,res)=>{const email=str(req.body.email,254,true).toLowerCase(),password=str(req.body.password,256,true);const user=(await pool.query('SELECT * FROM admins WHERE email=$1',[email])).rows[0];const valid=verify(password,user?.password_hash||dummyHash);if(!user||!valid)throw error(401,'Correo o contraseña incorrectos.');res.json({token:jwt.sign({sub:String(user.id)},env.JWT_SECRET,{algorithm:'HS256',expiresIn:'4h',issuer:'andrea-api',audience:'andrea-admin'})});}));
app.get('/api/admin/posts',auth,wrap(async(req,res)=>res.json((await pool.query('SELECT * FROM posts ORDER BY updated_at DESC LIMIT 1000')).rows.map(publicPost))));
app.post('/api/admin/posts',auth,upload,wrap(async(req,res)=>{const p=postData(req.body);const key=await saveImage(req.file);let row;try{row=(await pool.query('INSERT INTO posts(kind,title,description,category,price,old_price,published,featured,image_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',[...p,key])).rows[0];}catch(e){await removeImage(key);throw e;}res.status(201).json(publicPost(row));}));
app.put('/api/admin/posts/:id',auth,upload,wrap(async(req,res)=>{const postId=id(req),p=postData(req.body);const newKey=await saveImage(req.file);let previous,row,client;try{client=await pool.connect();await client.query('BEGIN');previous=(await client.query('SELECT * FROM posts WHERE id=$1 FOR UPDATE',[postId])).rows[0];if(!previous)throw error(404,'Publicación no encontrada.');const key=newKey||(bool(req.body.remove_image)?null:previous.image_key);row=(await client.query('UPDATE posts SET kind=$1,title=$2,description=$3,category=$4,price=$5,old_price=$6,published=$7,featured=$8,image_key=$9,updated_at=now() WHERE id=$10 RETURNING *',[...p,key,postId])).rows[0];await client.query('COMMIT');}catch(e){if(client)await client.query('ROLLBACK').catch(()=>{});await removeImage(newKey);throw e;}finally{client?.release();}if(previous.image_key!==row.image_key)await removeImage(previous.image_key);res.json(publicPost(row));}));
app.delete('/api/admin/posts/:id',auth,wrap(async(req,res)=>{const row=(await pool.query('DELETE FROM posts WHERE id=$1 RETURNING image_key',[id(req)])).rows[0];if(!row)throw error(404,'Publicación no encontrada.');await removeImage(row.image_key);res.status(204).end();}));
app.put('/api/admin/settings',auth,wrap(async(req,res)=>{const b=req.body;const phone=str(b.whatsapp,20).replace(/\D/g,'');if(phone&&!/^\d{8,15}$/.test(phone))throw error(400,'WhatsApp inválido; incluye código de país.');const row=(await pool.query('UPDATE settings SET business_name=$1,whatsapp=$2,catalog_url=$3,intro=$4,instagram_url=$5 WHERE id=1 RETURNING *',[str(b.business_name,100,true),phone,url(b.catalog_url),str(b.intro,200,true),url(b.instagram_url)])).rows[0];res.json(row);}));
app.use((req,res)=>res.status(404).json({error:'Ruta no encontrada.'}));
app.use((e,req,res,next)=>{if(e instanceof multer.MulterError)return res.status(400).json({error:'Archivo inválido o mayor a 5 MB.'});if(e.status&&e.status<500)return res.status(e.status).json({error:e.message});if(e.status===503)return res.status(503).json({error:e.message});console.error('Error API',e.code||e.name);res.status(500).json({error:'No se pudo completar la operación.'});});
await pool.query(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
await pool.query('INSERT INTO admins(email,password_hash) VALUES($1,$2) ON CONFLICT(email) DO NOTHING',[env.ADMIN_EMAIL.trim().toLowerCase(),hash(env.ADMIN_PASSWORD.trim())]);
const server=app.listen(Number(env.PORT||4000),'0.0.0.0',()=>console.log('API lista'));process.on('SIGTERM',()=>server.close(()=>pool.end()));
