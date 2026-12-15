-- Starting configuration. Fee numbers are deliberately left at zero and marked unverified:
-- the owner confirms each marketplace's current fees on its own fee page before profit estimates use them.

insert into channels(key, name, sort, account_status, integration_mode) values
  ('whatnot','Whatnot',1,'not_set_up','csv'),
  ('ebay','eBay',2,'not_set_up','manual'),
  ('poshmark','Poshmark',3,'not_set_up','manual'),
  ('mercari','Mercari',4,'not_set_up','manual'),
  ('depop','Depop',5,'not_set_up','manual'),
  ('facebook','Facebook Marketplace',6,'not_set_up','manual'),
  ('shopify','Shopify',7,'not_set_up','manual'),
  ('direct','Direct sales',8,'active','manual'),
  ('consignment','Consignment',9,'not_set_up','manual'),
  ('vinted','Vinted (historical)',10,'historical','csv')
on conflict (key) do nothing;

insert into settings(key, value) values
  ('business', '{"name":"Resale Studio","owner_name":"Kaitlyn"}'),
  ('aging_buckets', '[30,60,90,180,365]'),
  ('aging_actions', '{"0":"list","31":"update_description","61":"review_price","91":"markdown","181":"live_show","366":"bundle"}'),
  ('accounting', '{"method":"specific_identification","reviewed_with_accountant":false}'),
  ('purchasing', '{"monthly_budget_cents":null,"hard_limit":false,"target_margin_bp":null}'),
  ('notifications', '{"shipping_deadlines":true,"sold_elsewhere":true,"missing_inventory":true,"unreconciled":true,"return_deadlines":true,"capacity":true,"aged":true,"low_supplies":true,"daily_summary":true,"weekly_summary":true}'),
  ('label', '{"format":"dk1209","symbology":"code128"}')
on conflict (key) do nothing;
