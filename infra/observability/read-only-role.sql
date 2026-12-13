-- Create/login credentials separately in your private operator workflow.
-- These grants expose only columns needed by the schema45 operations observer.
GRANT USAGE ON SCHEMA public,pgboss TO orilla_operations;
GRANT SELECT(version) ON pgboss.version TO orilla_operations;
GRANT SELECT(name) ON pgboss.queue TO orilla_operations;
GRANT SELECT(name,state,blocked,start_after,started_on,created_on,expire_seconds,heartbeat_seconds,heartbeat_on) ON pgboss.job TO orilla_operations;
GRANT SELECT(stopped_on,heartbeat_seconds,heartbeat_on) ON pgboss.instance TO orilla_operations;
GRANT SELECT(sent_at) ON public.job_outbox,public.rendition_outbox,public.track_outbox,public.master_outbox,public.legacy_mp4_outbox TO orilla_operations;
GRANT SELECT(delivered_at,attempts,next_attempt_at,attempt_token) ON public.webhook_deliveries TO orilla_operations;
GRANT SELECT(sent_at,consumed_at,expires_at,attempts,failed_at,lease_until,next_attempt_at) ON public.dashboard_password_resets TO orilla_operations;
GRANT SELECT(delivered_at,cancelled_at,attempts,next_attempt_at,lease_until) ON public.data_channel_deliveries TO orilla_operations;
GRANT SELECT(status,bytes,measured_generation,generation,measured_finished_at,next_scan_at) ON public.video_storage_usage TO orilla_operations;
GRANT SELECT(created_at,writer_finished_at,cleaned_at) ON public.storage_write_intents TO orilla_operations;
GRANT SELECT(first_seen_at,next_check_at) ON public.upload_multipart_cleanup TO orilla_operations;
