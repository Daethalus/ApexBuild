-- Model secrets for OpenAI-compatible endpoints: where one is, what it speaks and its models.
ALTER TABLE `account_model_secrets` ADD `base_url` text;
ALTER TABLE `account_model_secrets` ADD `api` text;
ALTER TABLE `account_model_secrets` ADD `endpoint_catalog` text;
