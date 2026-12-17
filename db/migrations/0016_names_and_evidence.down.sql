drop table designation_evidence;
drop trigger account_name_kept on app_account;
drop function account_name_kept();
drop index app_account_one_name;
drop function name_key(text);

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
                           'crane_setup', 'crane_setup_end', 'device_fault', 'device_fault_update',
                           'designation', 'designation_end'] loop
    return query execute format(
      'select %L::text, r.id::text, record_hash(to_jsonb(r)) from %I r where r.tenant_id = current_setting(''app.tenant_id'', true) %s',
      t, t, '');
  end loop;
end $$;
