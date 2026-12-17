-- Removes the app's accounts and sessions. The crane_app role stays: a role
-- belongs to the whole server, and another database may use it. Its grants on
-- the remaining tables stay with it.
drop table app_session;
drop table app_account;
