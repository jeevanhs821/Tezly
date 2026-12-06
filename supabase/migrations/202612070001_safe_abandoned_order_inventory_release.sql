-- Adds a fail-closed, service-role-only cleanup path for abandoned Stripe test orders.
-- This migration is intentionally local-only until the live schema is verified and approved.
-- No existing terminal payment sessions are backfilled as provider-verified.

alter table public.payment_sessions
  add column if not exists terminal_confirmed_at timestamptz,
  add column if not exists provider_reconciled_at timestamptz;

create or replace function public.list_abandoned_stripe_orders(p_after_order_id integer default 0,p_limit integer default 100)
returns table(order_id integer)
language sql security definer set search_path = '' as $$
  select o.id
  from public.orders o
  where o.id > greatest(coalesce(p_after_order_id,0),0)
    and o.payment_mode='stripe_test'
    and o.status='pending_payment'
    and exists (
      select 1 from public.payment_sessions ps
      where ps.order_id=o.id
        and (
          ps.status='paid' or ps.status is null or ps.status not in ('open','failed','expired','paid')
          or (ps.status in ('open','failed','expired') and (
            (ps.status='open' and ps.expires_at<=clock_timestamp())
            or ps.terminal_confirmed_at is null
            or ps.provider_reconciled_at is null
            or ps.provider_reconciled_at<=clock_timestamp()-interval '5 minutes'
            or ps.terminal_confirmed_at<=clock_timestamp()-interval '24 hours'
          ))
        )
    )
  order by o.id
  limit least(greatest(coalesce(p_limit,100),1),500);
$$;

create or replace function public.record_payment_session_reconciliation(
  p_payment_session_id uuid,p_provider_session_id text,p_terminal_status text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_order_id integer; v_order public.orders%rowtype; v_session public.payment_sessions%rowtype; v_now timestamptz:=clock_timestamp();
begin
  if p_payment_session_id is null or nullif(p_provider_session_id,'') is null or p_terminal_status is null or p_terminal_status not in ('failed','expired') then
    raise exception 'Invalid terminal reconciliation request' using errcode='22023';
  end if;
  select order_id into v_order_id from public.payment_sessions where id=p_payment_session_id;
  if v_order_id is null then return jsonb_build_object('recorded',false,'status','payment_session_missing'); end if;
  select * into v_order from public.orders where id=v_order_id for update;
  if v_order.id is null or v_order.payment_mode<>'stripe_test' or v_order.status<>'pending_payment' then
    return jsonb_build_object('recorded',false,'status',coalesce(v_order.status,'order_unavailable'));
  end if;
  perform ps.id from public.payment_sessions ps where ps.order_id=v_order_id order by ps.id for update;
  select * into v_session from public.payment_sessions where id=p_payment_session_id and order_id=v_order_id for update;
  if v_session.id is null or v_session.provider_session_id is distinct from p_provider_session_id then
    return jsonb_build_object('recorded',false,'status','provider_session_mismatch');
  end if;
  if v_session.status='paid' then return jsonb_build_object('recorded',false,'status','paid'); end if;
  if v_session.status not in ('open','failed','expired') then return jsonb_build_object('recorded',false,'status','unknown_payment_status'); end if;
  update public.payment_sessions
    set status=case when status='open' then p_terminal_status else status end,
        terminal_confirmed_at=coalesce(terminal_confirmed_at,v_now),
        provider_reconciled_at=v_now
    where id=v_session.id;
  select * into v_session from public.payment_sessions where id=p_payment_session_id;
  return jsonb_build_object('recorded',true,'status',v_session.status,
    'terminal_confirmed_at',v_session.terminal_confirmed_at,'provider_reconciled_at',v_session.provider_reconciled_at);
end $$;

create or replace function public.mark_payment_session_failed_after_expiry(p_payment_session_id uuid,p_provider_session_id text,p_user_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_order_id integer; v_order public.orders%rowtype; v_session public.payment_sessions%rowtype; v_now timestamptz:=clock_timestamp();
begin
  select order_id into v_order_id from public.payment_sessions where id=p_payment_session_id and user_id=p_user_id;
  if v_order_id is null then return false; end if;
  select * into v_order from public.orders where id=v_order_id and user_id=p_user_id for update;
  if v_order.id is null then return false; end if;
  perform ps.id from public.payment_sessions ps where ps.order_id=v_order_id order by ps.id for update;
  select * into v_session from public.payment_sessions where id=p_payment_session_id and order_id=v_order_id and user_id=p_user_id for update;
  if v_session.id is null or v_session.provider_session_id is distinct from p_provider_session_id then return false; end if;
  if v_session.status='paid' then return false; end if;
  if v_session.status not in ('open','expired') then return false; end if;
  update public.payment_sessions
    set status='expired',terminal_confirmed_at=coalesce(terminal_confirmed_at,v_now),provider_reconciled_at=v_now
    where id=v_session.id;
  return true;
end $$;

create or replace function public.process_payment_session_event(p_payment_session_id uuid,p_event_type text,p_provider_session_id text,p_paid boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_order_id integer; v_session public.payment_sessions%rowtype; v_order public.orders%rowtype; v_now timestamptz:=clock_timestamp();
begin
  if p_event_type is null or p_paid is null
    or (p_paid and p_event_type not in ('checkout.session.completed','checkout.session.async_payment_succeeded'))
    or (not p_paid and p_event_type not in ('checkout.session.async_payment_failed','checkout.session.expired')) then
    raise exception 'Unsupported payment event state' using errcode='22023';
  end if;
  select order_id into v_order_id from public.payment_sessions where id=p_payment_session_id;
  if v_order_id is null then raise exception 'Payment session missing' using errcode='P0002'; end if;
  select * into v_order from public.orders where id=v_order_id for update;
  if v_order.id is null then raise exception 'Payment order missing' using errcode='P0002'; end if;
  perform ps.id from public.payment_sessions ps where ps.order_id=v_order_id order by ps.id for update;
  select * into v_session from public.payment_sessions where id=p_payment_session_id and order_id=v_order_id for update;
  if v_session.id is null or v_session.provider_session_id is distinct from p_provider_session_id then
    raise exception 'Payment session mismatch' using errcode='P0002';
  end if;
  if p_paid and v_order.status='cancelled' and exists(
    select 1 from public.order_events
    where order_id=v_order.id and status='cancelled'
      and note='Unpaid Stripe order expired; inventory released after reconciliation'
  ) then
    return jsonb_build_object('applied',false,'status','payment_succeeded_after_inventory_release');
  end if;
  if v_session.status='paid' then
    if p_paid and v_order.status='pending_payment' and v_order.payment_mode='stripe_test' then
      update public.orders set status='placed' where id=v_order.id;
      insert into public.order_events(order_id,status,at,note) values(v_order.id,'placed',v_now,'Reconciled verified online payment');
      return jsonb_build_object('applied',true,'status','paid');
    end if;
    return jsonb_build_object('applied',false,'status','paid');
  end if;
  if p_paid then
    if v_order.status<>'pending_payment' or v_order.payment_mode<>'stripe_test'
      or v_session.status not in ('open','failed','expired')
      or exists(select 1 from public.payment_sessions where order_id=v_order.id and status='paid') then
      return jsonb_build_object('applied',false,'status',case when v_order.status='cancelled' then 'cancelled' else 'already_paid_or_unavailable' end);
    end if;
    update public.payment_sessions set status='paid',terminal_confirmed_at=null,provider_reconciled_at=v_now where id=v_session.id;
    update public.orders set status='placed' where id=v_order.id;
    insert into public.order_events(order_id,status,at,note) values(v_order.id,'placed',v_now,'Verified online payment');
    return jsonb_build_object('applied',true,'status','paid');
  end if;
  if v_session.status='expired' and p_event_type='checkout.session.expired' then
    return jsonb_build_object('applied',true,'status','expired');
  end if;
  if v_session.status<>'open' then return jsonb_build_object('applied',false,'status',v_session.status); end if;
  update public.payment_sessions
    set status=case when p_event_type='checkout.session.expired' then 'expired' else 'failed' end,
        terminal_confirmed_at=null,provider_reconciled_at=null
    where id=v_session.id;
  return jsonb_build_object('applied',true,'status',case when p_event_type='checkout.session.expired' then 'expired' else 'failed' end);
end $$;

create or replace function public.release_abandoned_stripe_order(p_order_id integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_order public.orders%rowtype; v_line record; v_now timestamptz:=clock_timestamp(); v_latest_terminal timestamptz;
begin
  select * into v_order from public.orders where id=p_order_id for update;
  if v_order.id is null then return jsonb_build_object('released',false,'reason','order_not_found'); end if;
  if v_order.status='cancelled' then return jsonb_build_object('released',false,'reason','already_released_or_cancelled'); end if;
  if v_order.payment_mode is distinct from 'stripe_test' or v_order.status is distinct from 'pending_payment' then
    return jsonb_build_object('released',false,'reason','order_not_eligible');
  end if;
  perform ps.id from public.payment_sessions ps where ps.order_id=v_order.id order by ps.id for update;
  if not exists(select 1 from public.payment_sessions where order_id=v_order.id) then
    return jsonb_build_object('released',false,'reason','no_payment_attempts');
  end if;
  if exists(select 1 from public.payment_sessions where order_id=v_order.id and status='paid') then
    return jsonb_build_object('released',false,'reason','paid_attempt_present');
  end if;
  if exists(select 1 from public.payment_sessions where order_id=v_order.id
    and (status is null or status not in ('failed','expired') or provider_session_id is null or terminal_confirmed_at is null
      or provider_reconciled_at is null or provider_reconciled_at<v_now-interval '5 minutes')) then
    return jsonb_build_object('released',false,'reason','payment_attempt_not_freshly_terminal');
  end if;
  select max(terminal_confirmed_at) into v_latest_terminal from public.payment_sessions where order_id=v_order.id;
  if v_latest_terminal is null or v_latest_terminal>v_now-interval '24 hours' then
    return jsonb_build_object('released',false,'reason','24_hour_grace_not_elapsed');
  end if;
  if not exists(select 1 from public.order_lines where order_id=v_order.id) then
    return jsonb_build_object('released',false,'reason','order_lines_missing');
  end if;
  if exists(
    select 1 from public.order_lines ol
    where ol.order_id=v_order.id
      and (ol.variant_id is null or ol.qty is null or ol.qty<=0
        or not exists(select 1 from public.variants v where v.id=ol.variant_id))
  ) then
    return jsonb_build_object('released',false,'reason','invalid_order_lines');
  end if;
  for v_line in
    select variant_id,qty from public.order_lines where order_id=v_order.id order by variant_id
  loop
    update public.inventory set stock=stock+v_line.qty
      where store_id=v_order.store_id and variant_id=v_line.variant_id;
    if not found then raise exception 'Inventory row missing; release was rolled back' using errcode='P0001'; end if;
  end loop;
  update public.orders set status='cancelled' where id=v_order.id and status='pending_payment';
  if not found then raise exception 'Order state changed; release was rolled back' using errcode='P0001'; end if;
  insert into public.order_events(order_id,status,at,note)
    values(v_order.id,'cancelled',v_now,'Unpaid Stripe order expired; inventory released after reconciliation');
  return jsonb_build_object('released',true,'status','cancelled');
end $$;

revoke all on function public.list_abandoned_stripe_orders(integer,integer) from public,anon,authenticated;
grant execute on function public.list_abandoned_stripe_orders(integer,integer) to service_role;
revoke all on function public.record_payment_session_reconciliation(uuid,text,text) from public,anon,authenticated;
grant execute on function public.record_payment_session_reconciliation(uuid,text,text) to service_role;
revoke all on function public.mark_payment_session_failed_after_expiry(uuid,text,uuid) from public,anon,authenticated;
grant execute on function public.mark_payment_session_failed_after_expiry(uuid,text,uuid) to service_role;
revoke all on function public.process_payment_session_event(uuid,text,text,boolean) from public,anon,authenticated;
grant execute on function public.process_payment_session_event(uuid,text,text,boolean) to service_role;
revoke all on function public.release_abandoned_stripe_order(integer) from public,anon,authenticated;
grant execute on function public.release_abandoned_stripe_order(integer) to service_role;
