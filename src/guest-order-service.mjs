// Guest checkout persistence orchestration with injected dependencies.
export async function submitGuestOrder(raw, deps) {
  let order;
  try { order = deps.validate(raw); } catch (error) { return {status:400,body:{error:error.message}}; }
  const success = (row,status) => ({status,body:{ok:true,order_id:row.id,total_minor:row.total_minor,currency:"UAH"}});
  let hash, existing, quote;
  try {
    hash = await deps.hash(JSON.stringify(order));
    existing = await deps.store.find(order.request_id);
  } catch { return {status:503,body:{error:"Order storage unavailable"}}; }
  if (existing) return existing.request_hash === hash ? success(existing,200) : {status:409,body:{error:"Order request already used"}};
  try {
    quote = deps.price(order,await deps.loadCatalog());
  } catch (error) { return {status:error instanceof TypeError?400:503,body:{error:error instanceof TypeError?error.message:"Catalog unavailable"}}; }
  const row = {id:deps.makeId(),...order,request_hash:hash,items_json:JSON.stringify(quote.items),total_minor:quote.total_minor,currency:"UAH"};
  let inserted;
  try {
    inserted = await deps.store.insert(row);
    if (!inserted) {
      existing = await deps.store.find(order.request_id);
      if (!existing) return {status:503,body:{error:"Order storage unavailable"}};
      return existing.request_hash === hash ? success(existing,200) : {status:409,body:{error:"Order request already used"}};
    }
  } catch { return {status:503,body:{error:"Order storage unavailable"}}; }
  // Only a newly persisted order is eligible for a first notification.
  // Failure must never turn a saved order into a failed checkout.
  let notified=false;
  try { notified = await deps.notify(row) === true; } catch {}
  try { await deps.store.markNotification(row.id,notified?"sent":"failed"); } catch {}
  return success(row,201);
}

export function d1GuestOrderStore(db) {
  return {
    async find(requestId) {
      return db.prepare("SELECT id, request_hash, total_minor FROM guest_orders WHERE request_id = ?").bind(requestId).first();
    },
    async insert(row) {
      const result=await db.prepare("INSERT INTO guest_orders (id, request_id, request_hash, first_name, last_name, phone, city, branch, payment, comment, items_json, total_minor, currency) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING").bind(row.id,row.request_id,row.request_hash,row.first_name,row.last_name,row.phone,row.city,row.branch,row.payment,row.comment,row.items_json,row.total_minor,row.currency).run();
      if (result.success !== true || !Number.isInteger(result.meta?.changes)) throw new Error("Order insert not confirmed");
      return result.meta.changes === 1;
    },
    async markNotification(id,status) {
      await db.prepare("UPDATE guest_orders SET notification_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(status,id).run();
    }
  };
}
