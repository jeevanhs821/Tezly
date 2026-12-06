create or replace function private.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.profiles p where p.user_id = (select auth.uid()) and p.role = 'admin');
$$;
revoke all on function private.is_admin() from public, anon;
grant execute on function private.is_admin() to authenticated;

alter table public.profiles enable row level security;
alter table public.stores enable row level security;
alter table public.delivery_zones enable row level security;
alter table public.categories enable row level security;
alter table public.products enable row level security;
alter table public.product_variants enable row level security;
alter table public.inventory enable row level security;
alter table public.addresses enable row level security;
alter table public.carts enable row level security;
alter table public.cart_items enable row level security;
alter table public.orders enable row level security;
alter table public.order_items enable row level security;
alter table public.order_events enable row level security;
alter table public.support_tickets enable row level security;
alter table public.payment_webhook_events enable row level security;

grant usage on schema public to anon, authenticated;
grant select on public.stores, public.delivery_zones, public.categories, public.products, public.product_variants, public.inventory to anon, authenticated;
grant select, update on public.profiles to authenticated;
grant select, insert, update, delete on public.addresses to authenticated;
grant select on public.carts, public.cart_items, public.orders, public.order_items, public.order_events, public.support_tickets to authenticated;
grant insert, update on public.support_tickets to authenticated;
grant select, insert, update, delete on public.categories, public.products, public.product_variants, public.inventory, public.stores, public.delivery_zones to authenticated;
grant select on public.orders to authenticated;
grant usage, select on all sequences in schema public to authenticated;

create policy catalogue_active_stores on public.stores for select to anon, authenticated using (active);
create policy catalogue_active_zones on public.delivery_zones for select to anon, authenticated using (active and exists (select 1 from public.stores s where s.id=store_id and s.active));
create policy catalogue_active_categories on public.categories for select to anon, authenticated using (active);
create policy catalogue_active_products on public.products for select to anon, authenticated using (active and exists (select 1 from public.categories c where c.id=category_id and c.active));
create policy catalogue_active_variants on public.product_variants for select to anon, authenticated using (active and exists (select 1 from public.products p where p.id=product_id and p.active));
create policy catalogue_inventory on public.inventory for select to anon, authenticated using (exists(select 1 from public.stores s where s.id=store_id and s.active));

create policy profile_owner_read on public.profiles for select to authenticated using (user_id=(select auth.uid()));
create policy profile_admin_read on public.profiles for select to authenticated using ((select private.is_admin()));
create policy profile_owner_update on public.profiles for update to authenticated using (user_id=(select auth.uid())) with check (user_id=(select auth.uid()));
create policy profile_admin_update on public.profiles for update to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));

create policy address_owner_all on public.addresses for all to authenticated using (user_id=(select auth.uid())) with check (user_id=(select auth.uid()));
create policy address_admin_all on public.addresses for all to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy carts_owner_read on public.carts for select to authenticated using (user_id=(select auth.uid()));
create policy carts_admin_all on public.carts for all to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy cart_items_owner_read on public.cart_items for select to authenticated using (exists(select 1 from public.carts c where c.id=cart_id and c.user_id=(select auth.uid())));
create policy cart_items_admin_all on public.cart_items for all to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));

create policy order_owner_read on public.orders for select to authenticated using (user_id=(select auth.uid()));
create policy order_admin_all on public.orders for all to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy order_item_owner_read on public.order_items for select to authenticated using (exists(select 1 from public.orders o where o.id=order_id and o.user_id=(select auth.uid())));
create policy order_item_admin_all on public.order_items for all to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy order_event_owner_read on public.order_events for select to authenticated using (exists(select 1 from public.orders o where o.id=order_id and o.user_id=(select auth.uid())));
create policy order_event_admin_all on public.order_events for all to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy ticket_owner_read on public.support_tickets for select to authenticated using (user_id=(select auth.uid()));
create policy ticket_owner_create on public.support_tickets for insert to authenticated with check (user_id=(select auth.uid()) and exists(select 1 from public.orders o where o.id=order_id and o.user_id=(select auth.uid())));
create policy ticket_admin_all on public.support_tickets for all to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy admin_stores on public.stores for all to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy admin_zones on public.delivery_zones for all to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy admin_categories on public.categories for all to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy admin_products on public.products for all to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy admin_variants on public.product_variants for all to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));
create policy admin_inventory on public.inventory for all to authenticated using ((select private.is_admin())) with check ((select private.is_admin()));

create or replace function public.set_cart_item(p_store_id bigint,p_variant_id bigint,p_quantity integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_user uuid := auth.uid(); v_cart_id bigint; v_old_store bigint; v_available integer;
begin
  if v_user is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if p_quantity is null or p_quantity < 0 or p_quantity > 20 then raise exception 'Invalid quantity' using errcode='22023'; end if;
  if not exists(select 1 from public.stores where id=p_store_id and active) then raise exception 'Store unavailable' using errcode='P0002'; end if;
  select id,store_id into v_cart_id,v_old_store from public.carts where user_id=v_user for update;
  if v_cart_id is null then
    insert into public.carts(user_id,store_id) values(v_user,p_store_id) returning id into v_cart_id;
  elsif v_old_store is distinct from p_store_id then
    delete from public.cart_items where cart_id=v_cart_id;
    update public.carts set store_id=p_store_id where id=v_cart_id;
  end if;
  if p_quantity=0 then
    delete from public.cart_items where cart_id=v_cart_id and variant_id=p_variant_id;
    return jsonb_build_object('ok',true,'quantity',0);
  end if;
  select least(v.max_per_order,greatest(i.quantity-i.reserved,0)) into v_available
    from public.product_variants v join public.products p on p.id=v.product_id
    join public.inventory i on i.variant_id=v.id and i.store_id=p_store_id
    where v.id=p_variant_id and v.active and p.active for update of i;
  if v_available is null or v_available=0 then raise exception 'Product unavailable' using errcode='P0002'; end if;
  if p_quantity > v_available then raise exception 'Quantity exceeds current availability' using errcode='22023'; end if;
  insert into public.cart_items(cart_id,variant_id,quantity) values(v_cart_id,p_variant_id,p_quantity)
  on conflict(cart_id,variant_id) do update set quantity=excluded.quantity,updated_at=now();
  return jsonb_build_object('ok',true,'quantity',p_quantity,'store_id',p_store_id);
end $$;

create or replace function public.get_my_cart(p_store_id bigint default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_user uuid := auth.uid(); v_cart public.carts%rowtype; v_lines jsonb;
begin
  if v_user is null then raise exception 'Authentication required' using errcode='28000'; end if;
  select * into v_cart from public.carts where user_id=v_user;
  if v_cart.id is null then return jsonb_build_object('store_id',p_store_id,'lines','[]'::jsonb); end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',v.id,'product_id',p.id,'handle',p.handle,'name',p.name,'brand',p.brand,
    'unit',v.unit,'price_paise',v.price_paise,'mrp_paise',v.mrp_paise,'quantity',ci.quantity,'emoji',p.emoji,'badge',p.badge,
    'category',c.name,'stock',greatest(i.quantity-i.reserved,0),'max_per_order',v.max_per_order) order by p.name),'[]'::jsonb)
  into v_lines from public.cart_items ci join public.product_variants v on v.id=ci.variant_id
  join public.products p on p.id=v.product_id join public.categories c on c.id=p.category_id
  left join public.inventory i on i.variant_id=v.id and i.store_id=v_cart.store_id
  where ci.cart_id=v_cart.id;
  return jsonb_build_object('store_id',v_cart.store_id,'lines',v_lines);
end $$;

create or replace function public.price_my_cart(p_tip_paise integer default 0,p_donation boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_cart public.carts%rowtype; v_lines jsonb; v_outcomes jsonb; v_dropped jsonb; v_items integer; v_mrp integer;
  v_delivery integer; v_handling integer; v_small integer; v_tip integer; v_donation integer; v_total integer;
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if p_tip_paise is null or p_tip_paise not in (0,2000,3000,5000) then raise exception 'Invalid tip' using errcode='22023'; end if;
  select * into v_cart from public.carts where user_id=auth.uid();
  if v_cart.id is null then return jsonb_build_object('lines','[]'::jsonb,'outcomes','[]'::jsonb,'dropped','[]'::jsonb,'bill',jsonb_build_object('items_total_paise',0,'mrp_total_paise',0,'delivery_fee_paise',0,'handling_fee_paise',0,'small_cart_fee_paise',0,'surge_fee_paise',0,'tip_paise',0,'donation_paise',0,'grand_total_paise',0)); end if;
  with source as (
    select v.id,p.id product_id,p.handle,p.name,p.brand,v.unit,p.emoji,p.badge,c.name category,
      v.price_paise,v.mrp_paise,ci.quantity requested,greatest(coalesce(i.quantity-i.reserved,0),0) stock,v.max_per_order
    from public.cart_items ci join public.product_variants v on v.id=ci.variant_id
    join public.products p on p.id=v.product_id join public.categories c on c.id=p.category_id
    left join public.inventory i on i.variant_id=v.id and i.store_id=v_cart.store_id where ci.cart_id=v_cart.id
  ), calculated as (
    select *,least(requested,stock,max_per_order) quantity from source where stock>0
  )
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'product_id',product_id,'handle',handle,'name',name,'brand',brand,'unit',unit,
      'emoji',emoji,'badge',badge,'category',category,'price_paise',price_paise,'mrp_paise',mrp_paise,'qty',quantity,
      'line_total_paise',price_paise*quantity,'stock',stock,'max_per_order',max_per_order) order by name),'[]'::jsonb),
    coalesce(sum(price_paise*quantity),0)::integer,coalesce(sum(mrp_paise*quantity),0)::integer,
    coalesce(jsonb_agg(jsonb_build_object('id',id,'status',case when quantity<requested then 'capped' else 'ok' end,'qty',quantity)),'[]'::jsonb)
  into v_lines,v_items,v_mrp,v_outcomes from calculated;
  select coalesce(jsonb_agg(ci.variant_id),'[]'::jsonb) into v_dropped from public.cart_items ci
  where ci.cart_id=v_cart.id and not exists(select 1 from public.inventory i join public.product_variants v on v.id=i.variant_id
    join public.products p on p.id=v.product_id where i.variant_id=ci.variant_id and i.store_id=v_cart.store_id and i.quantity>i.reserved and v.active and p.active);
  v_delivery := case when v_items=0 or v_items>=14900 then 0 else 3500 end;
  v_handling := case when v_items=0 then 0 else 1300 end;
  v_small := case when v_items>0 and v_items<9900 then 2500 else 0 end;
  v_tip := case when v_items=0 then 0 else p_tip_paise end;
  v_donation := case when v_items>0 and p_donation then 100 else 0 end;
  v_total := v_items+v_delivery+v_handling+v_small+v_tip+v_donation;
  return jsonb_build_object('lines',v_lines,'outcomes',v_outcomes,'dropped',v_dropped,'bill',jsonb_build_object(
    'items_total_paise',v_items,'mrp_total_paise',v_mrp,'savings_paise',v_mrp-v_items,'delivery_fee_paise',v_delivery,
    'handling_fee_paise',v_handling,'small_cart_fee_paise',v_small,'surge_fee_paise',0,'tip_paise',v_tip,
    'donation_paise',v_donation,'grand_total_paise',v_total));
end $$;

create or replace function public.checkout_order(p_address_id bigint,p_checkout_key uuid,p_tip_paise integer default 0,p_donation boolean default false,p_payment_method text default 'cod')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_user uuid:=auth.uid(); v_cart public.carts%rowtype; v_addr public.addresses%rowtype; v_zone public.delivery_zones%rowtype; v_bill jsonb; v_line jsonb;
  v_order public.orders%rowtype; v_qty integer; v_available integer; v_store bigint;
begin
  if v_user is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if p_checkout_key is null then raise exception 'Checkout key required' using errcode='22023'; end if;
  if p_payment_method not in ('cod','stripe_test') then raise exception 'Invalid payment method' using errcode='22023'; end if;
  if p_tip_paise is null or p_tip_paise not in (0,2000,3000,5000) then raise exception 'Invalid tip' using errcode='22023'; end if;
  select * into v_order from public.orders where user_id=v_user and checkout_key=p_checkout_key;
  if v_order.id is not null then return jsonb_build_object('order_id',v_order.id,'order_number',v_order.order_number,'fulfillment_status',v_order.fulfillment_status,'payment_status',v_order.payment_status,'grand_total_paise',v_order.grand_total_paise,'idempotent_replay',true); end if;
  select * into v_cart from public.carts where user_id=v_user for update;
  if v_cart.id is null or v_cart.store_id is null then raise exception 'Cart or store missing' using errcode='P0001'; end if;
  select * into v_addr from public.addresses where id=p_address_id and user_id=v_user;
  select * into v_zone from public.delivery_zones z where z.id=v_addr.zone_id and z.store_id=v_cart.store_id and z.active;
  if v_addr.id is null or v_zone.id is null then raise exception 'Choose a valid delivery address for this store' using errcode='22023'; end if;
  v_bill := public.price_my_cart(p_tip_paise,p_donation);
  if jsonb_array_length(v_bill->'lines')=0 then raise exception 'Your cart is empty or unavailable' using errcode='P0001'; end if;
  if jsonb_array_length(v_bill->'dropped')>0 or exists(select 1 from jsonb_array_elements(v_bill->'outcomes') as e(value) where e.value->>'status'='capped') then raise exception 'Cart availability changed; review it before checkout' using errcode='P0001'; end if;
  for v_line in select value from jsonb_array_elements(v_bill->'lines') order by (value->>'id')::bigint loop
    v_qty:=(v_line->>'qty')::integer;
    select greatest(quantity-reserved,0) into v_available from public.inventory where store_id=v_cart.store_id and variant_id=(v_line->>'id')::bigint for update;
    if v_available is null or v_available<v_qty then raise exception 'Inventory changed; review your cart' using errcode='P0001'; end if;
  end loop;
  insert into public.orders(user_id,store_id,address_id,address_snapshot,checkout_key,fulfillment_status,payment_status,payment_provider,
    items_total_paise,mrp_total_paise,delivery_fee_paise,handling_fee_paise,small_cart_fee_paise,surge_fee_paise,tip_paise,donation_paise,grand_total_paise)
  values(v_user,v_cart.store_id,v_addr.id,jsonb_build_object('label',v_addr.label,'recipient_name',v_addr.recipient_name,'phone',v_addr.phone,'line1',v_addr.line1,'line2',v_addr.line2,'postal_code',v_addr.postal_code,'instructions',v_addr.instructions,'zone_id',v_zone.id,'area',v_zone.name,'eta_minutes',v_zone.eta_minutes),p_checkout_key,
    case when p_payment_method='cod' then 'placed' else 'pending_payment' end,'pending',case when p_payment_method='stripe_test' then 'stripe' else 'none' end,
    (v_bill->'bill'->>'items_total_paise')::integer,(v_bill->'bill'->>'mrp_total_paise')::integer,
    (v_bill->'bill'->>'delivery_fee_paise')::integer,(v_bill->'bill'->>'handling_fee_paise')::integer,
    (v_bill->'bill'->>'small_cart_fee_paise')::integer,(v_bill->'bill'->>'surge_fee_paise')::integer,
    (v_bill->'bill'->>'tip_paise')::integer,(v_bill->'bill'->>'donation_paise')::integer,(v_bill->'bill'->>'grand_total_paise')::integer)
  returning * into v_order;
  for v_line in select value from jsonb_array_elements(v_bill->'lines') order by (value->>'id')::bigint loop
    v_qty:=(v_line->>'qty')::integer;
    update public.inventory set quantity=quantity-v_qty,updated_at=now() where store_id=v_cart.store_id and variant_id=(v_line->>'id')::bigint and quantity-reserved>=v_qty;
    if not found then raise exception 'Inventory changed; review your cart' using errcode='P0001'; end if;
    insert into public.order_items(order_id,variant_id,sku_snapshot,product_name_snapshot,brand_snapshot,unit_snapshot,quantity,unit_price_paise,unit_mrp_paise)
    select v_order.id,v.id,v.sku,p.name,p.brand,v.unit,v_qty,v.price_paise,v.mrp_paise from public.product_variants v join public.products p on p.id=v.product_id where v.id=(v_line->>'id')::bigint;
  end loop;
  insert into public.order_events(order_id,actor_user_id,event_type,details) values(v_order.id,v_user,'order_created',jsonb_build_object('payment_status','pending'));
  delete from public.cart_items where cart_id=v_cart.id;
  return jsonb_build_object('order_id',v_order.id,'order_number',v_order.order_number,'fulfillment_status',v_order.fulfillment_status,'payment_status',v_order.payment_status,'grand_total_paise',v_order.grand_total_paise,'idempotent_replay',false);
end $$;

create or replace function public.cancel_my_order(p_order_id bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_order public.orders%rowtype; v_item record;
begin
  select * into v_order from public.orders where id=p_order_id and user_id=auth.uid() for update;
  if v_order.id is null then raise exception 'Order not found' using errcode='P0002'; end if;
  if v_order.fulfillment_status not in ('pending_payment','placed','confirmed') or v_order.payment_status in ('paid','processing','refunded','partially_refunded') then raise exception 'Order can no longer be cancelled online' using errcode='P0001'; end if;
  for v_item in select variant_id,quantity from public.order_items where order_id=v_order.id and variant_id is not null loop
    update public.inventory set quantity=quantity+v_item.quantity,updated_at=now() where store_id=v_order.store_id and variant_id=v_item.variant_id;
  end loop;
  update public.orders set fulfillment_status='cancelled',updated_at=now() where id=v_order.id;
  insert into public.order_events(order_id,actor_user_id,event_type) values(v_order.id,auth.uid(),'order_cancelled');
  return jsonb_build_object('ok',true,'order_number',v_order.order_number,'fulfillment_status','cancelled');
end $$;

create or replace function public.reorder_my_order(p_order_id bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_order public.orders%rowtype; v_cart_id bigint; v_old_store bigint; v_line record; v_existing integer; v_available integer; v_next integer;
begin
  select * into v_order from public.orders where id=p_order_id and user_id=auth.uid();
  if v_order.id is null then raise exception 'Order not found' using errcode='P0002'; end if;
  select id,store_id into v_cart_id,v_old_store from public.carts where user_id=auth.uid() for update;
  if v_cart_id is not null and v_old_store is distinct from v_order.store_id then delete from public.cart_items where cart_id=v_cart_id; end if;
  insert into public.carts(user_id,store_id) values(auth.uid(),v_order.store_id)
    on conflict(user_id) do update set store_id=excluded.store_id returning id into v_cart_id;
  for v_line in select variant_id,quantity from public.order_items where order_id=v_order.id and variant_id is not null loop
    select quantity into v_existing from public.cart_items where cart_id=v_cart_id and variant_id=v_line.variant_id;
    select greatest(i.quantity-i.reserved,0),v.max_per_order into v_available,v_next from public.inventory i
      join public.product_variants v on v.id=i.variant_id join public.products p on p.id=v.product_id
      where i.store_id=v_order.store_id and i.variant_id=v_line.variant_id and v.active and p.active;
    if v_available is not null and v_available>0 then
      v_next:=least(coalesce(v_existing,0)+v_line.quantity,v_available,v_next);
      insert into public.cart_items(cart_id,variant_id,quantity) values(v_cart_id,v_line.variant_id,v_next)
      on conflict(cart_id,variant_id) do update set quantity=excluded.quantity,updated_at=now();
    end if;
  end loop;
  return public.get_my_cart(v_order.store_id);
end $$;

create or replace function public.process_stripe_payment_event(p_event_id text,p_event_type text,p_order_id bigint,p_payment_reference text,p_paid boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(current_setting('request.jwt.claim.role',true),'') <> 'service_role' then raise exception 'Forbidden' using errcode='42501'; end if;
  if p_event_id is null or length(p_event_id)>255 then raise exception 'Invalid event id' using errcode='22023'; end if;
  insert into public.payment_webhook_events(provider_event_id,event_type) values(p_event_id,p_event_type) on conflict do nothing;
  if not found then return false; end if;
  update public.orders set payment_provider='stripe',payment_reference=coalesce(p_payment_reference,payment_reference),
    payment_status=case when p_paid then 'paid' else 'failed' end,
    fulfillment_status=case when p_paid then 'placed' else 'pending_payment' end,updated_at=now()
  where id=p_order_id and payment_status in ('pending','requires_action','processing','failed');
  if not found then raise exception 'Order cannot accept this payment event' using errcode='P0001'; end if;
  insert into public.order_events(order_id,event_type,details) values(p_order_id,'payment_'||case when p_paid then 'paid' else 'failed' end,jsonb_build_object('provider_event_id',p_event_id));
  return true;
end $$;

create or replace function public.attach_checkout_session(p_order_id bigint,p_session_id text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_order public.orders%rowtype;
begin
  if auth.uid() is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if p_session_id is null or length(p_session_id)>255 then raise exception 'Invalid payment session' using errcode='22023'; end if;
  select * into v_order from public.orders where id=p_order_id and user_id=auth.uid() for update;
  if v_order.id is null or v_order.payment_provider<>'stripe' or v_order.payment_status not in ('pending','failed','requires_action') then
    raise exception 'Order cannot accept a payment session' using errcode='P0001';
  end if;
  update public.orders set payment_reference=p_session_id,payment_status='requires_action',updated_at=now() where id=v_order.id;
  insert into public.order_events(order_id,actor_user_id,event_type) values(v_order.id,auth.uid(),'payment_session_created');
  return true;
end $$;

create or replace function public.admin_set_order_status(p_order_id bigint,p_status text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_order public.orders%rowtype;
begin
  if not private.is_admin() then raise exception 'Forbidden' using errcode='42501'; end if;
  if p_status not in ('confirmed','packing','out_for_delivery','arrived','delivered') then raise exception 'Invalid fulfillment status' using errcode='22023'; end if;
  select * into v_order from public.orders where id=p_order_id for update;
  if v_order.id is null then raise exception 'Order not found' using errcode='P0002'; end if;
  if v_order.payment_provider='stripe' and v_order.payment_status<>'paid' then raise exception 'Payment must be verified before fulfillment' using errcode='P0001'; end if;
  if not ((v_order.fulfillment_status='placed' and p_status='confirmed')
       or (v_order.fulfillment_status='confirmed' and p_status='packing')
       or (v_order.fulfillment_status='packing' and p_status='out_for_delivery')
       or (v_order.fulfillment_status='out_for_delivery' and p_status='arrived')
       or (v_order.fulfillment_status='arrived' and p_status='delivered')) then
    raise exception 'Invalid fulfillment transition' using errcode='P0001';
  end if;
  update public.orders set fulfillment_status=p_status,updated_at=now() where id=v_order.id;
  insert into public.order_events(order_id,actor_user_id,event_type,details) values(v_order.id,auth.uid(),'fulfillment_'||p_status,jsonb_build_object('from',v_order.fulfillment_status,'to',p_status));
  return true;
end $$;

create or replace function public.admin_create_product(
  p_category_id bigint,p_store_id bigint,p_handle text,p_name text,p_brand text,p_description text,p_emoji text,p_badge text,
  p_sku text,p_unit text,p_price_paise integer,p_mrp_paise integer,p_stock integer,p_max_per_order integer default 6)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_product_id bigint; v_variant_id bigint;
begin
  if not private.is_admin() then raise exception 'Forbidden' using errcode='42501'; end if;
  if p_price_paise is null or p_mrp_paise is null or p_stock is null or p_stock<0 or p_price_paise<0 or p_mrp_paise<p_price_paise or p_max_per_order not between 1 and 20 then
    raise exception 'Invalid product price, stock, or quantity limit' using errcode='22023';
  end if;
  if not exists(select 1 from public.categories where id=p_category_id) or not exists(select 1 from public.stores where id=p_store_id) then
    raise exception 'Category or store not found' using errcode='P0002';
  end if;
  insert into public.products(category_id,handle,name,brand,description,emoji,badge)
  values(p_category_id,p_handle,p_name,p_brand,p_description,p_emoji,p_badge) returning id into v_product_id;
  insert into public.product_variants(product_id,sku,unit,price_paise,mrp_paise,max_per_order)
  values(v_product_id,p_sku,p_unit,p_price_paise,p_mrp_paise,p_max_per_order) returning id into v_variant_id;
  insert into public.inventory(store_id,variant_id,quantity) values(p_store_id,v_variant_id,p_stock);
  return jsonb_build_object('product_id',v_product_id,'variant_id',v_variant_id,'handle',p_handle);
end $$;

revoke all on function public.set_cart_item(bigint,bigint,integer) from public,anon;
revoke all on function public.get_my_cart(bigint) from public,anon;
revoke all on function public.price_my_cart(integer,boolean) from public,anon;
revoke all on function public.checkout_order(bigint,uuid,integer,boolean,text) from public,anon;
revoke all on function public.cancel_my_order(bigint) from public,anon;
revoke all on function public.reorder_my_order(bigint) from public,anon;
revoke all on function public.process_stripe_payment_event(text,text,bigint,text,boolean) from public,anon,authenticated;
revoke all on function public.attach_checkout_session(bigint,text) from public,anon;
revoke all on function public.admin_set_order_status(bigint,text) from public,anon;
revoke all on function public.admin_create_product(bigint,bigint,text,text,text,text,text,text,text,text,integer,integer,integer,integer) from public,anon;
grant execute on function public.set_cart_item(bigint,bigint,integer) to authenticated;
grant execute on function public.get_my_cart(bigint) to authenticated;
grant execute on function public.price_my_cart(integer,boolean) to authenticated;
grant execute on function public.checkout_order(bigint,uuid,integer,boolean,text) to authenticated;
grant execute on function public.cancel_my_order(bigint) to authenticated;
grant execute on function public.reorder_my_order(bigint) to authenticated;
grant execute on function public.process_stripe_payment_event(text,text,bigint,text,boolean) to service_role;
grant execute on function public.attach_checkout_session(bigint,text) to authenticated;
grant execute on function public.admin_set_order_status(bigint,text) to authenticated;
grant execute on function public.admin_create_product(bigint,bigint,text,text,text,text,text,text,text,text,integer,integer,integer,integer) to authenticated;
grant usage on schema private to authenticated;
