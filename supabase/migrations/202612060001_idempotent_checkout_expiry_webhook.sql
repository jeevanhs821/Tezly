-- Treat Stripe's expiry webhook as processed when cancellation already expired
-- this same payment session. Paid and other terminal states remain unchanged.
create or replace function public.process_payment_session_event(p_payment_session_id uuid,p_event_type text,p_provider_session_id text,p_paid boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_order_id integer; v_session public.payment_sessions%rowtype; v_order public.orders%rowtype;
begin
  if p_event_type is null or p_paid is null
    or (p_paid and p_event_type not in ('checkout.session.completed','checkout.session.async_payment_succeeded'))
    or (not p_paid and p_event_type not in ('checkout.session.async_payment_failed','checkout.session.expired')) then
    raise exception 'Unsupported payment event state' using errcode='22023';
  end if;
  -- Lock order first everywhere (prepare, cancel, webhook), then its payment sessions.
  select order_id into v_order_id from public.payment_sessions where id=p_payment_session_id;
  if v_order_id is null then raise exception 'Payment session missing' using errcode='P0002'; end if;
  select * into v_order from public.orders where id=v_order_id for update;
  if v_order.id is null then raise exception 'Payment order missing' using errcode='P0002'; end if;
  select * into v_session from public.payment_sessions where id=p_payment_session_id and order_id=v_order_id for update;
  if v_session.id is null or v_session.provider_session_id is distinct from p_provider_session_id then
    raise exception 'Payment session mismatch' using errcode='P0002';
  end if;
  -- Never let an expiry event change a confirmed payment.
  if v_session.status='paid' then return jsonb_build_object('applied',false,'status','paid'); end if;
  -- The customer-return handler may have expired this row before Stripe's event arrives.
  -- A repeated expiry event is still successfully handled, without another write.
  if v_session.status='expired' and p_event_type='checkout.session.expired' and not p_paid then
    return jsonb_build_object('applied',true,'status','expired');
  end if;
  if v_session.status<>'open' then return jsonb_build_object('applied',false,'status',v_session.status); end if;
  if p_paid then
    if v_order.status<>'pending_payment' or exists(select 1 from public.payment_sessions where order_id=v_order.id and status='paid') then
      return jsonb_build_object('applied',false,'status',case when v_order.status='cancelled' then 'cancelled' else 'already_paid_or_unavailable' end);
    end if;
    update public.payment_sessions set status='paid' where id=v_session.id;
    update public.orders set status='placed' where id=v_order.id;
    insert into public.order_events(order_id,status,at,note) values(v_order.id,'placed',now(),'Verified online payment');
  else
    update public.payment_sessions
      set status=case when p_event_type='checkout.session.expired' then 'expired' else 'failed' end
      where id=v_session.id;
  end if;
  return jsonb_build_object('applied',true,'status',case when p_paid then 'paid' when p_event_type='checkout.session.expired' then 'expired' else 'failed' end);
end $$;

revoke all on function public.process_payment_session_event(uuid,text,text,boolean) from public, anon, authenticated;
grant execute on function public.process_payment_session_event(uuid,text,text,boolean) to service_role;
