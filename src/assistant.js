export const assistantSelect="SELECT enabled,title,greeting,show_floating,show_home,max_results,updated_at FROM beauty_assistant WHERE id=1";
export function assistantView(r){const {updated_at,...data}=r;return {...data,revision:new Date(updated_at).toISOString()};}
export function registerAssistant({app,pool,auth,wrap,error,str}){
 const read=async()=>assistantView((await pool.query(assistantSelect)).rows[0]);
 app.get('/api/assistant',wrap(async(req,res)=>{res.set('Cache-Control','no-store').json(await read());}));
 app.get('/api/admin/assistant',auth,wrap(async(req,res)=>res.json(await read())));
 app.put('/api/admin/assistant',auth,wrap(async(req,res)=>{
  const b=req.body||{};
  if(['enabled','show_floating','show_home'].some(k=>typeof b[k]!=='boolean')||!Number.isInteger(b.max_results)||b.max_results<2||b.max_results>6||!Number.isFinite(Date.parse(b.revision)))throw error(400,'Configuración inválida.');
  const title=str(b.title,80,true),greeting=str(b.greeting,300,true);
  const client=await pool.connect();
  try{await client.query('BEGIN');
   const r=await client.query("UPDATE beauty_assistant SET enabled=$1,title=$2,greeting=$3,show_floating=$4,show_home=$5,max_results=$6,updated_at=now() WHERE id=1 AND date_trunc('milliseconds',updated_at)=$7::timestamptz RETURNING id",[b.enabled,title,greeting,b.show_floating,b.show_home,b.max_results,b.revision]);
   if(!r.rowCount)throw error(409,'La configuración cambió. Recarga.');
   await client.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('beauty_assistant','update','1','Configuración del asistente de belleza')");
   await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  res.json(await read());
 }));
}
