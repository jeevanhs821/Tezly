const root=document.querySelector("#admin-root");
const data={summary:null,products:[],categories:[],stores:[],orders:[],tickets:[],errors:{}};
const esc=(value="")=>String(value).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const money=rupees=>`₹${Number(rupees||0).toFixed(2)}`;
async function api(path,options={}){
  const response=await fetch(path,{credentials:"same-origin",...options,headers:{...(options.body?{"content-type":"application/json"}:{}),...(options.headers||{})}});
  const body=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(body?.error?.message||"The request could not be completed.");
  return body;
}
const send=(method,body)=>({method,body:JSON.stringify(body)});
function toast(message){const el=document.createElement("div");el.className="admin-toast";el.textContent=message;document.body.append(el);setTimeout(()=>el.remove(),2800);}
function gate(title,message){root.innerHTML=`<section class="admin-gate"><h1>${esc(title)}</h1><p>${esc(message)}</p><a href="/">Return to Tezly</a></section>`;}
function options(items,idKey,label){return items.map(item=>`<option value="${esc(item[idKey])}">${esc(label(item))}</option>`).join("");}
function render(){
 const s=data.summary||{};
 const categories=options(data.categories,"id",x=>x.name),stores=options(data.stores,"id",x=>x.name||x.slug||`Store #${x.id}`);
 const productRows=data.products.map(p=>`<tr><td><b>${esc(p.name)}</b><small>${esc(p.brand)} · ${esc(p.unit)} · variant #${p.id}</small></td><td>${money(p.price)}<small>MRP ${money(p.mrp)}</small></td><td>${Number(p.stock)}<small>max ${Number(p.maxPerOrder)||0} / order</small></td><td>${esc(p.category)}</td></tr>`).join("")||`<tr><td colspan="4"><div class="admin-empty">No catalogue products found.</div></td></tr>`;
 const categoryRows=data.categories.map(c=>`<tr><td>${esc(c.name)}<small>${esc(c.slug)}</small></td><td>${esc(c.sort)}</td><td>${esc(c.emoji||"")}</td></tr>`).join("")||`<tr><td colspan="3"><div class="admin-empty">No categories found.</div></td></tr>`;
 const storeRows=data.stores.map(s=>`<tr><td>Store #${esc(s.id)}</td><td>${esc(s.id)}</td></tr>`).join("")||`<tr><td colspan="2">No stores found.</td></tr>`;
 const orderRows=data.orders.map(o=>`<tr><td><b>#${esc(o.id)}</b><small>${o.placed_at?new Date(o.placed_at).toLocaleString():"Date unavailable"}</small></td><td>${esc(o.status)}<small>Payment: ${esc(o.payment_mode)}</small></td><td>${money(o.bill?.grand_total)}</td><td>${(o.items||[]).map(i=>`${Number(i.qty)} × ${esc(i.name)} <small>${esc(i.unit_label)} · ${money(i.unit_price)}</small>`).join("<br>")||"—"}</td></tr>`).join("")||`<tr><td colspan="4"><div class="admin-empty">No orders found.</div></td></tr>`;
 const ticketRows=data.tickets.map(t=>`<tr><td>${t.id==null?"—":`#${esc(t.id)}`}<small>${t.order_id==null?"Order unavailable":`Order #${esc(t.order_id)}`}</small></td><td>${esc(t.category||"Support request")}<small>${esc(t.message||"No description provided")}</small></td><td>${esc(t.status||"Status unavailable")}</td><td>${t.created_at?new Date(t.created_at).toLocaleString():"Date unavailable"}</td></tr>`).join("")||`<tr><td colspan="4"><div class="admin-empty">No support tickets yet.</div></td></tr>`;
 const errors=Object.entries(data.errors).map(([section,message])=>`<p><b>${esc(section)}:</b> ${esc(message)}</p>`).join("");
 root.innerHTML=`<div class="admin-title"><div><h1>Store operations</h1><p>Catalog, stock, stores, orders, and support.</p></div><button class="admin-button secondary" id="refresh-admin">Refresh</button></div>
 ${errors?`<section class="admin-section admin-load-errors" role="status"><h2>Some sections could not be loaded</h2>${errors}</section>`:""}
 <section class="admin-stats"><article class="admin-stat"><small>Orders</small><strong>${Number(s.orders||0)}</strong></article><article class="admin-stat"><small>Confirmed online revenue</small><strong>${money(s.paidRevenue)}</strong></article><article class="admin-stat"><small>Open orders</small><strong>${Number(s.openOrders||0)}</strong></article><article class="admin-stat"><small>Products / stores</small><strong>${Number(s.products||0)} / ${Number(s.stores||0)}</strong></article></section>
 <section class="admin-section"><h2>Products and inventory</h2><p class="admin-note">Prices are shown in rupees from store inventory; MRP is stored on each variant.</p><div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Product</th><th>Store price / MRP</th><th>Available stock</th><th>Category</th></tr></thead><tbody>${productRows}</tbody></table></div>
 <h3>Update product details</h3><form class="admin-form" id="product-form"><label>Product ID<input name="productId" type="number" min="1" required></label><label>Product name<input name="name" maxlength="180" required></label><label>Brand<input name="brand" maxlength="120"></label><label>Emoji<input name="emoji" maxlength="20"></label><label class="span-2">Description<textarea name="description" maxlength="2000"></textarea></label><button class="admin-button span-2">Save product</button></form>
 <h3>Update a variant</h3><form class="admin-form" id="variant-form"><label>Variant ID<input name="variantId" type="number" min="1" required></label><label>Unit label<input name="unitLabel" maxlength="80" placeholder="500 g" required></label><label>MRP (₹)<input name="mrp" type="number" min="0" step="0.01" required></label><button class="admin-button span-2">Save variant</button></form>
 <h3>Adjust store inventory and price</h3><form class="admin-form" id="stock-form"><label>Store<select name="storeId" required>${stores}</select></label><label>Variant ID<input name="variantId" type="number" min="1" required></label><label>Selling price (₹)<input name="price" type="number" min="0" step="0.01" required></label><label>Available quantity<input name="quantity" type="number" min="0" step="1" required></label><label>Max per order<input name="maxPerOrder" type="number" min="1" step="1" required></label><button class="admin-button span-2">Save inventory</button></form>
 <p class="admin-note">Creating a product is disabled until the database has a verified atomic operation for inserting its product, variant, and inventory rows.</p></section>
 <div class="admin-grid"><section class="admin-section"><h2>Categories</h2><div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Name</th><th>Sort</th><th>Emoji</th></tr></thead><tbody>${categoryRows}</tbody></table></div><form class="admin-form" id="category-form"><label>Name<input name="name" required></label><label>Slug<input name="slug" pattern="[a-z0-9]+(-[a-z0-9]+)*" required></label><label>Emoji<input name="emoji" value="🛒"></label><label>Sort order<input name="sort" type="number" min="0" step="1" value="0" required></label><button class="admin-button span-2">Add category</button></form><p class="admin-note">Category visibility controls are unavailable because the categories table has no active column.</p></section>
 <section class="admin-section"><h2>Stores</h2><div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Store</th><th>ID</th></tr></thead><tbody>${storeRows}</tbody></table></div><p class="admin-note">Delivery-zone management is unavailable: this database has no delivery_zones table. Store editing is disabled until its write schema is confirmed.</p></section></div>
 <section class="admin-section"><h2>Orders</h2><div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Order</th><th>Status</th><th>Total</th><th>Order line snapshots</th></tr></thead><tbody>${orderRows}</tbody></table></div><p class="admin-note">Order status is shown read-only. Updating it safely requires an atomic status and order-event workflow.</p></section>
 <section class="admin-section"><h2>Support tickets</h2><div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Ticket</th><th>Issue</th><th>Status</th><th>Created</th></tr></thead><tbody>${ticketRows}</tbody></table></div><p class="admin-note">Ticket status updates are disabled until the live status constraints are verified.</p></section>`;
}
async function refresh(){
 const jobs=[
  ["summary","/api/admin/summary",value=>data.summary=value],
  ["catalog","/api/admin/catalog",value=>data.products=value],
  ["categories","/api/admin/categories",value=>data.categories=value],
  ["stores","/api/admin/stores",value=>data.stores=value.stores||[]],
  ["orders","/api/admin/orders",value=>data.orders=value],
  ["tickets","/api/admin/tickets",value=>data.tickets=value],
 ];
 const results=await Promise.allSettled(jobs.map(([,path])=>api(path)));
 data.errors={};
 results.forEach((result,index)=>{const [name,,accept]=jobs[index];if(result.status==="fulfilled")accept(result.value);else data.errors[name]=result.reason?.message||"Request failed.";});
 render();
}
async function init(){
 try{
  const config=await api("/api/config");
  if(!config.backendEnabled){gate("Store admin is not configured","Connect Supabase before opening the protected operations dashboard.");return;}
  await api("/api/admin/session");
  await refresh();
 }catch(error){gate("Administrator access required",error.message);}
}
function formValues(form){return Object.fromEntries(new FormData(form).entries());}
root.addEventListener("submit",async event=>{
 const form=event.target;if(!form.matches("form"))return;event.preventDefault();const values=formValues(form);const button=form.querySelector("button[type=submit],button:not([type])");if(button)button.disabled=true;
 try{
  if(form.id==="product-form") {const {productId,...body}=values;await api(`/api/admin/products/${Number(productId)}`,send("PATCH",body));}
  if(form.id==="variant-form") {const {variantId,...body}=values;await api(`/api/admin/variants/${Number(variantId)}`,send("PATCH",{...body,mrp:Number(body.mrp)}));}
  if(form.id==="stock-form") await api("/api/admin/inventory",send("PATCH",{...values,storeId:Number(values.storeId),variantId:Number(values.variantId),price:Number(values.price),quantity:Number(values.quantity),maxPerOrder:Number(values.maxPerOrder)}));
  if(form.id==="category-form") await api("/api/admin/categories",send("POST",{...values,sort:Number(values.sort)}));
  form.reset();await refresh();toast("Changes saved.");
 }catch(error){toast(error.message);}finally{if(button)button.disabled=false;}
});
root.addEventListener("click",async event=>{
 const button=event.target.closest("button");if(!button)return;
 if(button.id==="refresh-admin")try{await refresh();toast("Dashboard refreshed.");}catch(error){toast(error.message);}
});
init();
