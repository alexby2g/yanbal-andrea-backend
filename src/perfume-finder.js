export const perfumeSettingsSelect="SELECT enabled,show_home,show_catalog,title,intro,max_results,updated_at FROM perfume_finder_settings WHERE id=1";
export const perfumeProfilesSelect="SELECT f.post_id::text AS post_id,f.aromas,f.audiences,f.occasions FROM perfume_profiles f JOIN visible_posts p ON p.id=f.post_id WHERE p.kind IN ('product','promotion') AND lower(trim(p.category)) IN ('perfumería','perfumeria')";
export const perfumeSettingsView=r=>{const {updated_at,...data}=r;return {...data,revision:new Date(updated_at).toISOString()};};
const valid={aromas:['citrus','woody','floral','sweet','herbal','aquatic','spicy','amber'],audiences:['men','women','unisex'],occasions:['daily','work','evening','special']};
function validTags(b){return Object.keys(valid).every(k=>Array.isArray(b[k])&&b[k].length<=valid[k].length&&new Set(b[k]).size===b[k].length&&b[k].every(x=>valid[k].includes(x)));}
export function registerPerfumeFinder({app,pool,auth,wrap,error,str}){
 const read=async(admin=false)=>{const [s,p]=await Promise.all([pool.query(perfumeSettingsSelect),pool.query(admin?"SELECT post_id::text,aromas,audiences,occasions,source,updated_at FROM perfume_profiles ORDER BY post_id":perfumeProfilesSelect)]);return {settings:perfumeSettingsView(s.rows[0]),profiles:p.rows.map(r=>admin?{...r,revision:new Date(r.updated_at).toISOString()}:r)};};
 app.get('/api/perfume-finder',wrap(async(req,res)=>{res.set('Cache-Control','no-store').json(await read());}));
 app.get('/api/admin/perfume-finder',auth,wrap(async(req,res)=>res.json(await read(true))));
 app.put('/api/admin/perfume-finder/settings',auth,wrap(async(req,res)=>{
  const b=req.body||{};
  if(['enabled','show_home','show_catalog'].some(k=>typeof b[k]!=='boolean')||!Number.isInteger(b.max_results)||b.max_results<2||b.max_results>6||!Number.isFinite(Date.parse(b.revision)))throw error(400,'Configuración inválida.');
  const db=await pool.connect();try{await db.query('BEGIN');
   const q=await db.query("UPDATE perfume_finder_settings SET enabled=$1,show_home=$2,show_catalog=$3,title=$4,intro=$5,max_results=$6,updated_at=now() WHERE id=1 AND date_trunc('milliseconds',updated_at)=$7::timestamptz RETURNING id",[b.enabled,b.show_home,b.show_catalog,str(b.title,80,true),str(b.intro,300,true),b.max_results,b.revision]);
   if(!q.rowCount)throw error(409,'La configuración cambió. Recarga.');
   await db.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('perfume_finder','update','1','Configuración del buscador de perfumes')");await db.query('COMMIT');
  }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}
  res.json(await read(true));
 }));
 app.put('/api/admin/perfume-finder/profiles/:id',auth,wrap(async(req,res)=>{
  const id=req.params.id,b=req.body||{};
  if(!/^[1-9]\d{0,17}$/.test(id)||!validTags(b)||typeof b.remove!=='boolean'||b.revision!==null&&!Number.isFinite(Date.parse(b.revision)))throw error(400,'Ficha inválida.');
  const count=b.aromas.length+b.audiences.length+b.occasions.length;
  if(!b.remove&&(!count||b.verified!==true))throw error(400,'Selecciona características verificadas y confirma la fuente.');
  const source=b.remove?'':str(b.source,500,true);
  if(!b.remove&&source.length<5)throw error(400,'Indica una referencia de la información.');
  const db=await pool.connect();try{await db.query('BEGIN');
   const p=(await db.query("SELECT id FROM posts WHERE id=$1 AND deleted_at IS NULL AND kind IN ('product','promotion') AND lower(trim(category)) IN ('perfumería','perfumeria') FOR UPDATE",[id])).rows[0];
   if(!p)throw error(404,'Fragancia no disponible en el catálogo administrativo.');
   const old=(await db.query('SELECT updated_at FROM perfume_profiles WHERE post_id=$1 FOR UPDATE',[id])).rows[0];
   if((old?new Date(old.updated_at).toISOString():null)!==b.revision)throw error(409,'La ficha cambió. Recarga.');
   if(b.remove)await db.query('DELETE FROM perfume_profiles WHERE post_id=$1',[id]);
   else await db.query("INSERT INTO perfume_profiles(post_id,aromas,audiences,occasions,source) VALUES($1,$2,$3,$4,$5) ON CONFLICT(post_id) DO UPDATE SET aromas=EXCLUDED.aromas,audiences=EXCLUDED.audiences,occasions=EXCLUDED.occasions,source=EXCLUDED.source,updated_at=now()",[id,b.aromas,b.audiences,b.occasions,source]);
   await db.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('perfume_finder',$1,$2,$3)",[b.remove?'delete':'update',id,b.remove?'Ficha olfativa retirada':'Ficha olfativa verificada actualizada']);await db.query('COMMIT');
  }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}
  res.json(await read(true));
 }));
}
