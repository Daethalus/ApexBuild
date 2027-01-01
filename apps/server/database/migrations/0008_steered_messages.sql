-- A message can be given to the agent while it works, instead of after its reply.
ALTER TABLE `queued_messages` ADD `steer_run_id` text;
