-- Run once as the database bootstrap account in a fresh production project.
CREATE ROLE starr_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
DO $$
BEGIN
  EXECUTE format('ALTER ROLE starr_app PASSWORD %L',
      trim(both E'\r\n' from pg_read_file('/run/secrets/application_password')));
END $$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO starr_app;
