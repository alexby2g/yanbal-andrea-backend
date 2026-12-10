import multer from 'multer';
import rateLimit from 'express-rate-limit';
export const giftSettingsSelect="SELECT enabled,show_home,title,intro,updated_at FROM gift_settings WHERE id=1";
export const giftCollectionsSelect="SELECT c.id::text AS id,c.title,c.description,c.occasion,c.featured,c.sort_order,c.cover_key, (SELECT jsonb_agg(i.post_id::text ORDER BY i.position) FROM gift_collection_items i WHERE i.collection_id=c.id) AS product_ids FROM visible_gift_collections c ORDER BY c.featured DESC,c.sort_order,c.id LIMIT 100";
export function giftSettingsView(r){const {updated_at,...data}=r;return {...data,revision:new Date(updated_at).toISOString()};}
export function giftCollectionView(r,imageUrl,secure=false){
 const data={id:String(r.id),title:r.title,description:r.description,occasion:r.occasion,featured:r.featured,cover:imageUrl(r.cover_key),product_ids:r.product_ids||[]};
 return secure?{...data,published:r.published,archived:r.archived,sort_order:r.sort_order,start_date:r.start_date,end_date:r.end_date,season_id:r.season_id,active:r.active,revision:new Date(r.updated_at).toISOString()}:data;
}
export function registerGifts({app,pool,auth,wrap,error,str,campaignDate,saveImage,removeImage,imageUrl,oneUpload}){
 const adminSelect="SELECT c.*,c.start_date::text AS start_date,c.end_date::text AS end_date,EXISTS(SELECT 1 FROM visible_gift_collections v WHERE v.id=c.id) AS active,(SELECT jsonb_agg(i.post_id::text ORDER BY i.position) FROM gift_collection_items i WHERE i.collection_id=c.id) AS product_ids FROM gift_collections c ORDER BY archived,sort_order,id DESC";
 const read=async()=>{const [s,c,t]=await Promise.all([pool.query(giftSettingsSelect),pool.query(adminSelect),pool.query("SELECT id,name FROM all_seasonal_profiles WHERE NOT archived ORDER BY name")]);return {settings:giftSettingsView(s.rows[0]),collections:c.rows.map(r=>giftCollectionView(r,imageUrl,true)),seasons:t.rows};};
 const idOk=v=>/^[1-9]\d{0,17}$/.test(String(v))&&BigInt(v)<=9223372036854775807n;
 app.get('/api/gifts',wrap(async(req,res)=>{const [s,c]=await Promise.all([pool.query(giftSettingsSelect),pool.query(giftCollectionsSelect)]);res.set('Cache-Control','no-store').json({settings:giftSettingsView(s.rows[0]),collections:c.rows.map(r=>giftCollectionView(r,imageUrl))});}));
 app.get('/api/admin/gifts',auth,wrap(async(req,res)=>res.json(await read())));
 app.put('/api/admin/gifts/settings',auth,wrap(async(req,res)=>{
  const b=req.body||{};if(typeof b.enabled!=='boolean'||typeof b.show_home!=='boolean'||!Number.isFinite(Date.parse(b.revision)))throw error(400,'Configuración inválida.');
  const q=await pool.query("UPDATE gift_settings SET enabled=$1,show_home=$2,title=$3,intro=$4,updated_at=now() WHERE id=1 AND date_trunc('milliseconds',updated_at)=$5::timestamptz RETURNING id",[b.enabled,b.show_home,str(b.title,100,true),str(b.intro,500,true),b.revision]);if(!q.rowCount)throw error(409,'Configuración modificada. Recarga.');
  await pool.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('gift_settings','update','1','Regalos y colecciones')");res.json(await read());
 }));
 const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1048576,files:1,fields:1,fieldSize:12000,parts:3}}).single('cover');
 const save=wrap(async(req,res)=>{
  let b;try{b=JSON.parse(req.body.data);}catch{throw error(400,'Datos inválidos.');}
  const id=req.params.id;if(id&&!idOk(id))throw error(400,'Colección inválida.');
  if(!b||!['especial','navidad','cumpleanos','aniversario','madre','padre','valentin','agradecimiento'].includes(b.occasion)||['published','featured','remove_cover'].some(k=>typeof b[k]!=='boolean')||!Number.isInteger(b.sort_order)||b.sort_order<0||b.sort_order>9999||!Array.isArray(b.product_ids)||b.product_ids.length<1||b.product_ids.length>12||b.product_ids.some(x=>!idOk(x)))throw error(400,'Selecciona entre 1 y 12 productos distintos y revisa la configuración.');
  const ids=b.product_ids.map(String);if(new Set(ids).size!==ids.length)throw error(400,'No repitas productos.');
  const title=str(b.title,100,true),description=str(b.description,500),start=b.start_date?campaignDate(b.start_date,true):null,end=b.end_date?campaignDate(b.end_date,true):null;
  if(start&&end&&end<start)throw error(400,'Revisa las fechas.');
  const sid=b.season_id==null||b.season_id===''?null:Number(b.season_id);if(sid!==null&&(!Number.isSafeInteger(sid)||sid<1||sid>2147483647))throw error(400,'Temporada inválida.');
  let key=null,client,committed=false;
  try{
   if(req.file)key=await saveImage(req.file);
   client=await pool.connect();await client.query('BEGIN');await client.query("SELECT pg_advisory_xact_lock(hashtext('andrea-gifts'))");
   const valid=await client.query("SELECT id FROM posts WHERE id=ANY($1::bigint[]) AND kind IN ('product','promotion') AND deleted_at IS NULL",[ids]);if(valid.rowCount!==ids.length)throw error(400,'Algún producto ya no está disponible en el catálogo administrativo.');
   if(sid!==null&&!(await client.query("SELECT 1 FROM all_seasonal_profiles WHERE id=$1 AND NOT archived",[sid])).rowCount)throw error(400,'Temporada no disponible.');
   let old={};if(id){old=(await client.query("SELECT * FROM gift_collections WHERE id=$1 FOR UPDATE",[id])).rows[0];if(!old)throw error(404,'Colección no encontrada.');if(old.archived)throw error(400,'Recupera la colección antes de editar.');if(new Date(old.updated_at).toISOString()!==b.revision)throw error(409,'La colección cambió. Recarga.');}
   else if(Number((await client.query('SELECT count(*) FROM gift_collections')).rows[0].count)>=100)throw error(400,'Límite de 100 colecciones.');
   const cover=key||(b.remove_cover?null:old.cover_key||null);
   const values=[title,description,b.occasion,b.published,b.featured,b.sort_order,start,end,sid,cover];
   const q=id?await client.query("UPDATE gift_collections SET title=$1,description=$2,occasion=$3,published=$4,featured=$5,sort_order=$6,start_date=$7,end_date=$8,season_id=$9,cover_key=$10,updated_at=now() WHERE id=$11 RETURNING id",[...values,id]):await client.query("INSERT INTO gift_collections(title,description,occasion,published,featured,sort_order,start_date,end_date,season_id,cover_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id",values);
   const cid=q.rows[0].id;
   await client.query('DELETE FROM gift_collection_items WHERE collection_id=$1',[cid]);
   await client.query('INSERT INTO gift_collection_items(collection_id,post_id,position) SELECT $1,x.id,x.n FROM unnest($2::bigint[]) WITH ORDINALITY AS x(id,n)',[cid,ids]);
   await client.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('gift_collections',$1,$2,$3)",[id?'update':'create',String(cid),title]);
   await client.query('COMMIT');committed=true;
  }catch(e){if(client&&!committed)await client.query('ROLLBACK').catch(()=>{});if(key&&!committed)await removeImage(key);throw e;}finally{client?.release();}
  res.json(await read());
 });
 app.post('/api/admin/gifts/collections',auth,rateLimit({windowMs:60000,limit:10}),oneUpload,upload,save);
 app.put('/api/admin/gifts/collections/:id',auth,rateLimit({windowMs:60000,limit:10}),oneUpload,upload,save);
 app.put('/api/admin/gifts/collections/:id/archive',auth,wrap(async(req,res)=>{
  const id=req.params.id,b=req.body||{};if(!idOk(id)||typeof b.archived!=='boolean'||!Number.isFinite(Date.parse(b.revision)))throw error(400,'Estado inválido.');
  const q=await pool.query("UPDATE gift_collections SET archived=$1,published=CASE WHEN $1 THEN false ELSE published END,updated_at=now() WHERE id=$2 AND date_trunc('milliseconds',updated_at)=$3::timestamptz RETURNING title",[b.archived,id,b.revision]);if(!q.rowCount)throw error(409,'La colección cambió. Recarga.');
  await pool.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('gift_collections',$1,$2,$3)",[b.archived?'archive':'restore',id,q.rows[0].title]);res.json(await read());
 }));
}
