import rateLimit from 'express-rate-limit';
import multer from 'multer';

export function registerTestimonials({app,pool,auth,wrap,error,str,imageType}) {
 const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:1048576,files:1,fields:7,fieldSize:4096,parts:9}}).single('photo');
 const limiter=rateLimit({windowMs:60*60*1000,limit:5,standardHeaders:true,legacyHeaders:false,message:{error:'Has alcanzado el límite de opiniones. Intenta más tarde.'}});
 const globalLimiter=rateLimit({windowMs:60*60*1000,limit:40,keyGenerator:()=> 'all-testimonials',standardHeaders:false,legacyHeaders:false,message:{error:'Hay muchas solicitudes. Intenta más tarde.'}});
 const fields="t.id::text,t.product_id::text,t.display_name,t.rating,t.comment,t.featured,t.created_at,(t.photo IS NOT NULL) AS has_photo";
 const visible="t.status='approved' AND (t.product_id IS NULL OR EXISTS(SELECT 1 FROM visible_posts v WHERE v.id=t.product_id AND v.kind IN ('product','promotion')))";
 const validId=v=>typeof v==='string'&&/^[1-9]\d{0,17}$/.test(v);
 const page=v=>{const n=Number(v??1);if(!Number.isSafeInteger(n)||n<1||n>10000)throw error(400,'Página inválida.');return n;};
 const noStore=(req,res,next)=>{res.set('Cache-Control','no-store');next();};
 app.get('/api/testimonials',noStore,wrap(async(req,res)=>{
  const product=req.query.product_id??null;
  if(product!==null&&!validId(product))throw error(400,'Producto inválido.');
  const p=page(req.query.page),limit=12,where=visible+' AND ($1::bigint IS NULL OR t.product_id=$1)';
  const [items,stats]=await Promise.all([
   pool.query('SELECT '+fields+',v.title AS product_title FROM testimonials t LEFT JOIN visible_posts v ON v.id=t.product_id WHERE '+where+' ORDER BY t.featured DESC,t.id DESC LIMIT $2 OFFSET $3',[product,limit,(p-1)*limit]),
   pool.query('SELECT count(*)::int AS count,round(avg(t.rating),1)::float AS average FROM testimonials t WHERE '+where,[product])
  ]);
  res.json({items:items.rows,stats:stats.rows[0],page:p,page_size:limit});
 }));
 app.post('/api/testimonials',noStore,limiter,globalLimiter,upload,wrap(async(req,res)=>{
  const b=req.body||{};
  if(b.website)throw error(400,'No se pudo recibir la opinión.');
  if(b.consent!=='true'&&b.consent!==true)throw error(400,'Debes autorizar la publicación de tu opinión.');
  const name=str(b.display_name,60,true),comment=str(b.comment,800,true),rating=Number(b.rating);
  if(name.length<2||comment.length<10||!Number.isInteger(rating)||rating<1||rating>5)throw error(400,'Escribe un nombre, una valoración de 1 a 5 y un comentario de al menos 10 caracteres.');
  if(/https?:\/\/|www\.|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(name+' '+comment))throw error(400,'Evita enlaces y datos de contacto en tu opinión.');
  const product=b.product_id||null;
  if(product!==null&&(!validId(product)||!(await pool.query("SELECT 1 FROM visible_posts WHERE id=$1 AND kind IN ('product','promotion')",[product])).rowCount))throw error(400,'El producto no está disponible.');
  let type=null;
  if(req.file){if(b.photo_consent!=='true')throw error(400,'Autoriza la publicación de tu fotografía.');[,type]=imageType(req.file.buffer);}
  // Serialize duplicate checks without storing visitor IP addresses.
  const client=await pool.connect();
  try{
   await client.query('BEGIN');
   await client.query("SELECT pg_advisory_xact_lock(hashtext('yanbal-testimonial-submission'))");
   const duplicate=await client.query("SELECT 1 FROM testimonials WHERE lower(display_name)=lower($1) AND lower(comment)=lower($2) AND product_id IS NOT DISTINCT FROM $3::bigint AND created_at>now()-interval '7 days'",[name,comment,product]);
   if(duplicate.rowCount)throw error(409,'Ya recibimos una opinión igual.');
   await client.query('INSERT INTO testimonials(product_id,display_name,rating,comment,photo,photo_type) VALUES($1,$2,$3,$4,$5,$6)',[product,name,rating,comment,req.file?.buffer??null,type]);
   await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  res.status(201).json({message:'Gracias por compartir tu experiencia. Andrea revisará tu opinión antes de publicarla.'});
 }));
 const photo=secure=>wrap(async(req,res)=>{
  if(!validId(req.params.id))throw error(400,'ID inválido.');
  const r=(await pool.query('SELECT t.photo,t.photo_type FROM testimonials t WHERE t.id=$1 AND t.photo IS NOT NULL'+(secure?'':' AND '+visible),[req.params.id])).rows[0];
  if(!r)throw error(404,'Fotografía no disponible.');
  res.set({'Cache-Control':'no-store','Content-Type':r.photo_type,'Cross-Origin-Resource-Policy':'cross-origin','X-Content-Type-Options':'nosniff'}).send(r.photo);
 });
 app.get('/api/testimonials/:id/photo',photo(false));
 app.get('/api/admin/testimonials/:id/photo',auth,photo(true));
 app.get('/api/admin/testimonials',auth,wrap(async(req,res)=>{
  const status=req.query.status??'pending',p=page(req.query.page);
  if(!['pending','approved','rejected','archived','all'].includes(status))throw error(400,'Estado inválido.');
  const [items,counts,stats]=await Promise.all([
   pool.query('SELECT '+fields+',t.status,t.consent_at,p.title AS product_title FROM testimonials t LEFT JOIN posts p ON p.id=t.product_id WHERE ($1=\'all\' OR t.status=$1) ORDER BY t.id DESC LIMIT 30 OFFSET $2',[status,(p-1)*30]),
   pool.query('SELECT status,count(*)::int AS count FROM testimonials GROUP BY status'),
   pool.query('SELECT count(*)::int AS count,round(avg(t.rating),1)::float AS average FROM testimonials t WHERE '+visible)
  ]);
  res.json({items:items.rows,counts:Object.fromEntries(counts.rows.map(r=>[r.status,r.count])),stats:stats.rows[0],page:p,page_size:30});
 }));
 app.put('/api/admin/testimonials/:id',auth,wrap(async(req,res)=>{
  if(!validId(req.params.id))throw error(400,'ID inválido.');
  const status=req.body?.status,featured=req.body?.featured;
  if(!['pending','approved','rejected','archived'].includes(status)||typeof featured!=='boolean'||(featured&&status!=='approved'))throw error(400,'Moderación inválida.');
  const client=await pool.connect();
  try{
   await client.query('BEGIN');
   const r=await client.query('UPDATE testimonials SET status=$1,featured=$2,updated_at=now() WHERE id=$3 RETURNING id',[status,featured,req.params.id]);
   if(!r.rowCount)throw error(404,'Opinión no encontrada.');
   await client.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('testimonials',$1,$2,'Moderación de opinión')",[status,req.params.id]);
   await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  res.json({ok:true});
 }));
}
