-- Correct checkout line iteration without rerunning earlier migrations.
-- Apply after 202612050001_fix_checkout_jsonb_record_alias.sql.
create or replace function public.checkout_order(p_address_id integer,p_checkout_key uuid,p_tip_paise integer default 0,p_donation boolean default false,p_payment_method text default 'cod')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_user uuid:=auth.uid(); v_cart public.carts%rowtype; v_address public.addresses%rowtype;
  v_order_id integer; v_bill jsonb; v_line record; v_eta integer := 20;
begin
  if v_user is null then raise exception 'Authentication required' using errcode='28000'; end if;
  if p_checkout_key is null or p_tip_paise is null or p_tip_paise not in (0,2000,3000,5000) or p_payment_method is null or p_payment_method not in ('cod','stripe_test') then
    raise exception 'Invalid checkout request' using errcode='22023';
  end if;
  select id into v_order_id from public.orders where user_id=v_user and checkout_key=p_checkout_key;
  if v_order_id is not null then return jsonb_build_object('order_id',v_order_id,'idempotent_replay',true); end if;
  select * into v_cart from public.carts where user_id=v_user for update;
  if v_cart.id is null then raise exception 'Cart or store missing' using errcode='P0001'; end if;
  select * into v_address from public.addresses where id=p_address_id and user_id=v_user;
  if v_address.id is null then raise exception 'Choose an address owned by your account' using errcode='22023'; end if;
  -- No delivery-zone table exists. Eligibility is limited to an owned address and an existing selected store.
  if not exists(select 1 from public.stores where id=v_cart.store_id) then raise exception 'Selected store unavailable' using errcode='P0001'; end if;
  -- Lock all inventory rows before calculating prices and stock so concurrent checkout cannot oversell
  -- or create a bill from values that change before the order lines are snapshotted.
  perform i.variant_id from public.inventory i
    join public.cart_items ci on ci.variant_id=i.variant_id
    where ci.cart_id=v_cart.id and i.store_id=v_cart.store_id
    order by i.variant_id for update of i;
  v_bill := public.price_my_cart(p_tip_paise,p_donation);
  if jsonb_array_length(v_bill->'lines')=0 or jsonb_array_length(v_bill->'dropped')>0
    or exists(
      select 1
      from jsonb_array_elements(v_bill->'outcomes') as outcome(value)
      where outcome.value->>'status'='capped'
    ) then
    raise exception 'Cart availability changed; review it before checkout' using errcode='P0001';
  end if;
  for v_line in
    select line_item.value
    from jsonb_array_elements(v_bill->'lines') as line_item(value)
    order by (line_item.value->>'id')::integer
  loop
    update public.inventory set stock=stock-((v_line.value->>'qty')::integer)
    where store_id=v_cart.store_id and variant_id=(v_line.value->>'id')::integer
      and stock >= (v_line.value->>'qty')::integer;
    if not found then raise exception 'Inventory changed; review your cart' using errcode='P0001'; end if;
  end loop;
  insert into public.orders(user_id,store_id,address_snapshot,bill,payment_mode,status,eta_minutes,placed_at,checkout_key)
  values(v_user,v_cart.store_id,coalesce(jsonb_build_object('id',v_address.id,'label',v_address.label,'line1',v_address.line1,'area',v_address.area,'lat',v_address.lat,'lng',v_address.lng),'{}'::jsonb),
    jsonb_build_object('items_total',((v_bill->'bill'->>'items_total_paise')::numeric/100),
      'mrp_total',((v_bill->'bill'->>'mrp_total_paise')::numeric/100),
      'delivery_fee',((v_bill->'bill'->>'delivery_fee_paise')::numeric/100),
      'handling_fee',((v_bill->'bill'->>'handling_fee_paise')::numeric/100),
      'small_cart_fee',((v_bill->'bill'->>'small_cart_fee_paise')::numeric/100),
      'tip',((v_bill->'bill'->>'tip_paise')::numeric/100),
      'donation',((v_bill->'bill'->>'donation_paise')::numeric/100),
      'grand_total',((v_bill->'bill'->>'grand_total_paise')::numeric/100)),
    p_payment_method,case when p_payment_method='cod' then 'placed' else 'pending_payment' end,v_eta,now(),p_checkout_key)
  returning id into v_order_id;
  for v_line in
    select line_item.value
    from jsonb_array_elements(v_bill->'lines') as line_item(value)
    order by (line_item.value->>'id')::integer
  loop
    insert into public.order_lines(order_id,variant_id,name,unit_label,emoji,qty,unit_price,mrp)
    select v_order_id,v.id,p.name,v.unit_label,coalesce(p.emoji,'🛒'),(v_line.value->>'qty')::integer,i.price,v.mrp
    from public.variants v join public.products p on p.id=v.product_id
    join public.inventory i on i.variant_id=v.id and i.store_id=v_cart.store_id
    where v.id=(v_line.value->>'id')::integer;
  end loop;
  insert into public.order_events(order_id,status,at,note)
  values(v_order_id,case when p_payment_method='cod' then 'placed' else 'pending_payment' end,now(),'Order created');
  if p_payment_method='stripe_test' then
    insert into public.payment_sessions(user_id,store_id,address_id,lines,bill,amount,status,expires_at,created_at,order_id)
    select v_user,v_cart.store_id,v_address.id,
      coalesce(jsonb_agg(jsonb_build_object('variant_id',ol.variant_id,'name',ol.name,'unit_label',ol.unit_label,
        'emoji',ol.emoji,'qty',ol.qty,'unit_price',ol.unit_price,'mrp',ol.mrp)),'[]'::jsonb),
      (select coalesce(bill,'{}'::jsonb) from public.orders where id=v_order_id),
      (select (bill->>'grand_total')::numeric from public.orders where id=v_order_id),'open',now()+interval '30 minutes',now(),v_order_id
    from public.order_lines ol where ol.order_id=v_order_id;
  end if;
  delete from public.cart_items where cart_id=v_cart.id;
  return jsonb_build_object('order_id',v_order_id,'status',case when p_payment_method='cod' then 'placed' else 'pending_payment' end,'idempotent_replay',false);
end $$;
