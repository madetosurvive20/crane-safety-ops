-- Puts the end of a designation back into the designation row, and lets the
-- row be changed again. The seals of designations and their ends stay in
-- record_seal, which is never changed: a seal check run after this undo
-- reports each of them as removed.
drop trigger written_once on designation;
drop trigger seal_record on designation;
alter table designation add column ended_on date, add column ended_by text;
update designation d set ended_on = e.ended_on, ended_by = e.recorded_by from designation_end e where e.designation_id = d.id;
alter table designation add check (ended_on is null or ended_on >= designated_on);

create or replace function keeps_medical_records(p_tenant text) returns boolean language sql stable as $$
  select exists (
    select 1 from designation d
    where d.tenant_id = p_tenant and d.kind = 'medical_custodian' and d.user_id = current_setting('app.user_id', true)
      and d.designated_on <= current_date and (d.ended_on is null or d.ended_on > current_date))
$$;

create or replace function sealed_record_hashes() returns table (table_name text, record_id text, record_hash text)
language plpgsql stable security definer set search_path = public set timezone = 'UTC' as $$
declare t text;
begin
  foreach t in array array['medical_examination', 'medical_examination_result', 'certification_evidence', 'certification_decision',
                           'certificate', 'certification_amendment', 'certification_attachment',
                           'certification_evidence_detail', 'equipment', 'equipment_inspection', 'equipment_assembly',
                           'crane_assignment', 'crane_assignment_cancellation',
                           'crane_tag', 'crane_tag_clearance', 'crane_wind_limit', 'wind_reading', 'record_photo',
                           'load_chart', 'load_chart_row', 'load_chart_check', 'lift_plan', 'lift_plan_approval',
                           'lift_briefing', 'lift_briefing_sign_in', 'lift_briefing_refusal', 'action_item', 'action_update',
                           'ai_output', 'ai_image', 'ai_decision',
                           'crane_setup', 'crane_setup_end', 'device_fault', 'device_fault_update'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;
drop table designation_end;
