CREATE TABLE IF NOT EXISTS admins (
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 email text UNIQUE NOT NULL,
 password_hash text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS settings (
 id integer PRIMARY KEY CHECK (id = 1),
 business_name text NOT NULL DEFAULT 'Yanbal con Andrea',
 whatsapp text NOT NULL DEFAULT '',
 catalog_url text NOT NULL DEFAULT '',
 intro text NOT NULL DEFAULT 'Descubre tu belleza, a tu manera.',
 instagram_url text NOT NULL DEFAULT ''
);
INSERT INTO settings (id) VALUES (1) ON CONFLICT DO NOTHING;
-- Public social profile links, independent of account credentials.
ALTER TABLE settings ADD COLUMN IF NOT EXISTS facebook_url text NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN IF NOT EXISTS tiktok_url text NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS posts (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 kind text NOT NULL CHECK(kind IN ('product','promotion','news')),
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 150),
 description text NOT NULL DEFAULT '',
 category text NOT NULL DEFAULT 'Otros',
 price numeric(12,2) CHECK(price >= 0),
 old_price numeric(12,2) CHECK(old_price >= 0),
 image_key text,
 published boolean NOT NULL DEFAULT false,
 featured boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK(old_price IS NULL OR (price IS NOT NULL AND old_price >= price))
);
CREATE INDEX IF NOT EXISTS posts_public_idx ON posts (published,kind,featured,created_at DESC);

-- Galerías: conserva la foto anterior como portada, sin copiar objetos R2.
ALTER TABLE posts ADD COLUMN IF NOT EXISTS image_keys text[] NOT NULL DEFAULT ARRAY[]::text[];

-- Portada dinámica. La imagen inicial solo se crea en la primera migración.
DO $migration$
BEGIN
 PERFORM pg_advisory_xact_lock(710241);
 IF to_regclass('public.banners') IS NULL THEN
  CREATE TABLE banners (
   id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
   alt_text text NOT NULL CHECK(length(alt_text) BETWEEN 1 AND 150),
   title text NOT NULL DEFAULT '',
   subtitle text NOT NULL DEFAULT '',
   button_text text NOT NULL DEFAULT '',
   placement text NOT NULL DEFAULT 'both' CHECK(placement IN ('home','catalog','both')),
   target text NOT NULL DEFAULT 'none' CHECK(target IN ('none','catalog','promotions','memories','whatsapp','product','external')),
   target_value text NOT NULL DEFAULT '',
   image_key text,
   bundled boolean NOT NULL DEFAULT false,
   active boolean NOT NULL DEFAULT true,
   sort_order integer NOT NULL DEFAULT 0,
   created_at timestamptz NOT NULL DEFAULT now(),
   updated_at timestamptz NOT NULL DEFAULT now(),
   CHECK(image_key IS NOT NULL OR bundled)
  );
  CREATE INDEX banners_public_idx ON banners(active,placement,sort_order,id);
  INSERT INTO banners(alt_text,placement,target,bundled,active,sort_order)
    VALUES('Colección de perfumes Yanbal: OHM Black, 43°N y Ccori','both','catalog',true,true,0);
 END IF;
END
$migration$;

-- Escaparate de fotos independientes. Conservar el banner original como opción oculta.
DO $showcase$
DECLARE original banners%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(710242);
 IF NOT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='banners' AND column_name='layout') THEN
  ALTER TABLE banners ADD COLUMN layout text NOT NULL DEFAULT 'tile' CHECK(layout IN ('tile','wide'));
  ALTER TABLE banners ADD COLUMN asset_slot integer NOT NULL DEFAULT 0 CHECK(asset_slot BETWEEN 0 AND 3);
  UPDATE banners SET layout='wide';
  SELECT * INTO original FROM banners WHERE bundled=true AND active=true AND title='' AND subtitle='' AND button_text='' AND alt_text='Colección de perfumes Yanbal: OHM Black, 43°N y Ccori' ORDER BY id LIMIT 1;
  IF FOUND AND (SELECT count(*) FROM banners)<=27 THEN
   UPDATE banners SET active=false WHERE id=original.id;
   UPDATE banners SET sort_order=sort_order+3 WHERE sort_order>original.sort_order;
   INSERT INTO banners(alt_text,placement,target,target_value,bundled,active,sort_order,layout,asset_slot)
   VALUES
    ('OHM Black',original.placement,original.target,original.target_value,true,true,original.sort_order+1,'tile',1),
    ('43°N Parallel',original.placement,original.target,original.target_value,true,true,original.sort_order+2,'tile',2),
    ('Ccori Parfum',original.placement,original.target,original.target_value,true,true,original.sort_order+3,'tile',3);
  END IF;
 END IF;
END
$showcase$;

-- Personalización visual: independiente de publicaciones y portadas.
CREATE TABLE IF NOT EXISTS site_appearance (
 id integer PRIMARY KEY CHECK (id=1),
 data jsonb NOT NULL DEFAULT '{}'::jsonb,
 logo_key text,
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK(jsonb_typeof(data)='object')
);
INSERT INTO site_appearance(id) VALUES(1) ON CONFLICT DO NOTHING;

ALTER TABLE posts ADD COLUMN IF NOT EXISTS video_key text;
CREATE TABLE IF NOT EXISTS media_assets(object_key text PRIMARY KEY,kind text NOT NULL CHECK(kind IN ('image','video')),title text NOT NULL,bytes integer NOT NULL CHECK(bytes>0 AND bytes<=26214400),created_at timestamptz NOT NULL DEFAULT now());

-- Aggregate counters only; no user identifier or message content.
CREATE TABLE IF NOT EXISTS analytics_daily (
 day date NOT NULL, kind text NOT NULL CHECK(kind IN ('session_start','page_view','product_view','photo_view','favorite_add','whatsapp_click','whatsapp_product','video_play')),
 page text NOT NULL CHECK(page IN ('home','catalog','magazine','memories','product','other')), post_id bigint NOT NULL DEFAULT 0 CHECK(post_id>=0), photo smallint NOT NULL DEFAULT 0 CHECK(photo BETWEEN 0 AND 8), total bigint NOT NULL DEFAULT 0 CHECK(total>=0), PRIMARY KEY(day,kind,page,post_id,photo)
);

-- Campaign management. Existing posts remain unscheduled and retain their visibility.
CREATE TABLE IF NOT EXISTS campaigns (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 code text NOT NULL CHECK(code ~ '^C(0[1-9]|1[0-3])$'),
 year integer NOT NULL CHECK(year BETWEEN 2000 AND 2100),
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
 start_date date NOT NULL,end_date date NOT NULL CHECK(end_date>=start_date),
 archived boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(code,year)
);
ALTER TABLE posts ADD COLUMN IF NOT EXISTS campaign_id bigint REFERENCES campaigns(id) ON DELETE RESTRICT;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS visible_from date;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS visible_until date;
CREATE INDEX IF NOT EXISTS posts_campaign_idx ON posts(campaign_id);
ALTER TABLE posts ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS reel_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS reel_order integer NOT NULL DEFAULT 0 CHECK(reel_order BETWEEN 0 AND 9999);
CREATE OR REPLACE VIEW visible_posts AS
 SELECT p.* FROM posts p LEFT JOIN campaigns c ON c.id=p.campaign_id
 WHERE p.published AND p.deleted_at IS NULL
 AND (p.visible_from IS NULL OR p.visible_from<=(now() AT TIME ZONE 'America/La_Paz')::date)
 AND (p.visible_until IS NULL OR p.visible_until>=(now() AT TIME ZONE 'America/La_Paz')::date)
 AND (p.campaign_id IS NULL OR (NOT c.archived AND (now() AT TIME ZONE 'America/La_Paz')::date BETWEEN c.start_date AND c.end_date));

ALTER TABLE admins ADD COLUMN IF NOT EXISTS session_version integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS posts_trash_idx ON posts(deleted_at) WHERE deleted_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS admin_audit(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, resource text NOT NULL,action text NOT NULL,record_id text NOT NULL DEFAULT '',label text NOT NULL DEFAULT '',created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_audit_created_idx ON admin_audit(created_at DESC);
CREATE OR REPLACE FUNCTION andrea_audit_change() RETURNS trigger LANGUAGE plpgsql AS $audit$
DECLARE before_row jsonb; after_row jsonb; item jsonb; operation text; description text;
BEGIN
 IF TG_OP<>'INSERT' THEN before_row=to_jsonb(OLD); END IF;
 IF TG_OP<>'DELETE' THEN after_row=to_jsonb(NEW); END IF;
 item=COALESCE(after_row,before_row);operation=lower(TG_OP);
 IF TG_TABLE_NAME='posts' AND TG_OP='UPDATE' THEN
  IF before_row->>'deleted_at' IS NULL AND after_row->>'deleted_at' IS NOT NULL THEN operation='trash';
  ELSIF before_row->>'deleted_at' IS NOT NULL AND after_row->>'deleted_at' IS NULL THEN operation='restore';
  ELSIF before_row->>'published' IS DISTINCT FROM after_row->>'published' THEN operation=CASE WHEN (after_row->>'published')::boolean THEN 'enable' ELSE 'hide' END;
  END IF;
 ELSIF TG_TABLE_NAME='campaigns' AND TG_OP='UPDATE' AND before_row->>'archived' IS DISTINCT FROM after_row->>'archived' THEN
  operation=CASE WHEN (after_row->>'archived')::boolean THEN 'archive' ELSE 'restore' END;
 END IF;
 description=COALESCE(NULLIF(item->>'title',''),item->>'name',item->>'alt_text',CASE WHEN TG_TABLE_NAME='settings' THEN 'Configuración comercial' WHEN TG_TABLE_NAME='site_appearance' THEN 'Personalización visual' ELSE '' END);
 INSERT INTO admin_audit(resource,action,record_id,label) VALUES(TG_TABLE_NAME,operation,COALESCE(item->>'id',item->>'object_key',''),left(description,150));
 RETURN NULL;
END $audit$;
DO $audit_setup$
DECLARE name text;
BEGIN
 FOREACH name IN ARRAY ARRAY['posts','campaigns','banners','settings','site_appearance','media_assets'] LOOP
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='andrea_audit_change' AND tgrelid=to_regclass('public.'||name)) THEN
   EXECUTE format('CREATE TRIGGER andrea_audit_change AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION andrea_audit_change()',name);
  END IF;
 END LOOP;
END $audit_setup$;

-- Keep previously aggregated analytics; add one page category.
DO $reels_analytics$
BEGIN
 IF EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='analytics_daily'::regclass AND conname='analytics_daily_page_check' AND pg_get_constraintdef(oid) NOT LIKE '%reels%') THEN
  ALTER TABLE analytics_daily DROP CONSTRAINT analytics_daily_page_check;
  ALTER TABLE analytics_daily ADD CONSTRAINT analytics_daily_page_check CHECK(page IN ('home','catalog','magazine','memories','product','other','reels'));
 END IF;
END $reels_analytics$;

CREATE TABLE IF NOT EXISTS seasonal_design(
 id integer PRIMARY KEY CHECK(id=1),enabled boolean NOT NULL DEFAULT true,start_date date NOT NULL,end_date date NOT NULL CHECK(end_date>=start_date),title text NOT NULL,subtitle text NOT NULL DEFAULT '',motion boolean NOT NULL DEFAULT true,hero_key text,portrait_key text,square_key text,updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO seasonal_design(id,start_date,end_date,title,subtitle) VALUES(1,'2026-12-10','2026-12-31','Regala belleza esta Navidad','Sorprende a quienes quieres con detalles especiales. Descubre tus favoritos y consulta directamente con Andrea.') ON CONFLICT DO NOTHING;
DO $season_audit$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='andrea_audit_change' AND tgrelid='seasonal_design'::regclass) THEN
  CREATE TRIGGER andrea_audit_change AFTER INSERT OR UPDATE OR DELETE ON seasonal_design FOR EACH ROW EXECUTE FUNCTION andrea_audit_change();
 END IF;
END $season_audit$;

CREATE TABLE IF NOT EXISTS team_page(
 id integer PRIMARY KEY CHECK(id=1),enabled boolean NOT NULL DEFAULT true,title text NOT NULL,subtitle text NOT NULL,benefits jsonb NOT NULL DEFAULT '[]',faq jsonb NOT NULL DEFAULT '[]',contact_message text NOT NULL,updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO team_page(id,title,subtitle,benefits,faq,contact_message) VALUES(1,'Crece y emprende junto a Andrea','Conoce cómo funciona la actividad independiente de venta por catálogo Yanbal. Conversa con Andrea para conocer las condiciones, requisitos y próximos pasos antes de decidir.',
 '[{"title":"Conoce los productos","text":"Explora el catálogo y aprende a presentar las novedades a tus clientes."},{"title":"Organiza tu actividad","text":"Consulta cómo planificar pedidos y organizar tu tiempo según tus posibilidades."},{"title":"Acompañamiento","text":"Conversa con Andrea sobre orientación y materiales disponibles para empezar."}]',
 '[{"question":"¿Cómo puedo comenzar?","answer":"Escribe a Andrea para conocer el proceso de incorporación y los requisitos vigentes en Bolivia."},{"question":"¿Cuánto necesito invertir?","answer":"Las condiciones y posibles costos deben confirmarse con Andrea antes de inscribirte."},{"question":"¿Los ingresos están garantizados?","answer":"No. Los resultados dependen de las ventas, gastos, dedicación y condiciones comerciales aplicables."}]',
 'Hola Andrea, me interesa conocer cómo unirme a tu equipo Yanbal. ¿Podrías explicarme los requisitos, costos y condiciones actuales?') ON CONFLICT DO NOTHING;
DO $team_migration$
BEGIN
 IF EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='analytics_daily'::regclass AND conname='analytics_daily_page_check' AND pg_get_constraintdef(oid) NOT LIKE '%team%') THEN
 ALTER TABLE analytics_daily DROP CONSTRAINT analytics_daily_page_check;
 ALTER TABLE analytics_daily ADD CONSTRAINT analytics_daily_page_check CHECK(page IN ('home','catalog','magazine','memories','product','other','reels','team'));
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='andrea_audit_change' AND tgrelid='team_page'::regclass) THEN
 CREATE TRIGGER andrea_audit_change AFTER INSERT OR UPDATE OR DELETE ON team_page FOR EACH ROW EXECUTE FUNCTION andrea_audit_change();
 END IF;
END $team_migration$;

ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS background_key text;
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS decor_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS decor_candy boolean NOT NULL DEFAULT true;
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS decor_garland boolean NOT NULL DEFAULT true;
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS decor_lights boolean NOT NULL DEFAULT true;
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS decor_background boolean NOT NULL DEFAULT true;
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS decor_level text NOT NULL DEFAULT 'balanced' CHECK(decor_level IN ('subtle','balanced','festive'));

-- V3.4: opiniones moderadas; las fotografías permanecen privadas hasta aprobarse.
CREATE TABLE IF NOT EXISTS testimonials (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 product_id bigint REFERENCES posts(id) ON DELETE RESTRICT,
 display_name text NOT NULL CHECK(char_length(display_name) BETWEEN 2 AND 60),
 rating smallint NOT NULL CHECK(rating BETWEEN 1 AND 5),
 comment text NOT NULL CHECK(char_length(comment) BETWEEN 10 AND 800),
 consent_at timestamptz NOT NULL DEFAULT now(),
 photo bytea,
 photo_type text CHECK(photo_type IN ('image/jpeg','image/png','image/webp')),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','archived')),
 featured boolean NOT NULL DEFAULT false CHECK(NOT featured OR status='approved'),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK((photo IS NULL AND photo_type IS NULL) OR (photo IS NOT NULL AND photo_type IS NOT NULL AND octet_length(photo)<=1048576))
);
CREATE INDEX IF NOT EXISTS testimonials_status_idx ON testimonials(status,featured DESC,id DESC);
CREATE INDEX IF NOT EXISTS testimonials_product_idx ON testimonials(product_id,status,id DESC);

-- V3.4.1: optional ambient audio, independent of the seasonal artwork.
CREATE TABLE IF NOT EXISTS ambient_music (
 id smallint PRIMARY KEY CHECK(id=1),
 enabled boolean NOT NULL DEFAULT false,
 seasonal_only boolean NOT NULL DEFAULT true,
 title text NOT NULL DEFAULT 'Música navideña' CHECK(char_length(title) BETWEEN 1 AND 100),
 audio_key text,
 volume smallint NOT NULL DEFAULT 15 CHECK(volume BETWEEN 0 AND 50),
 loop boolean NOT NULL DEFAULT true,
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK(NOT enabled OR audio_key IS NOT NULL)
);
INSERT INTO ambient_music(id) VALUES(1) ON CONFLICT(id) DO NOTHING;

-- V3.6: keep the original Christmas record and its objects, add independent reusable profiles.
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS name text NOT NULL DEFAULT 'Navidad 2026';
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS theme text NOT NULL DEFAULT 'christmas';
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS palette jsonb NOT NULL DEFAULT '{"accent":"#9c421e","text":"#673420","background":"#fffaf1","light":"#dcb16b"}';
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS priority integer NOT NULL DEFAULT 0;
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS archived boolean NOT NULL DEFAULT false;
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS kicker text NOT NULL DEFAULT 'EDICIÓN NAVIDEÑA';
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS top_key text;
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS side_key text;
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS music_mode text NOT NULL DEFAULT 'inherit';
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS music_key text;
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS music_title text NOT NULL DEFAULT 'Música ambiental';
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS music_volume smallint NOT NULL DEFAULT 15;
ALTER TABLE seasonal_design ADD COLUMN IF NOT EXISTS music_loop boolean NOT NULL DEFAULT true;
CREATE TABLE IF NOT EXISTS seasonal_profiles (
 id integer GENERATED BY DEFAULT AS IDENTITY (START WITH 2) PRIMARY KEY CHECK(id>=2),
 enabled boolean NOT NULL DEFAULT false,start_date date NOT NULL,end_date date NOT NULL CHECK(end_date>=start_date),
 title text NOT NULL,subtitle text NOT NULL DEFAULT '',motion boolean NOT NULL DEFAULT true,
 hero_key text,portrait_key text,square_key text,updated_at timestamptz NOT NULL DEFAULT now(),background_key text,
 decor_enabled boolean NOT NULL DEFAULT true,decor_candy boolean NOT NULL DEFAULT true,decor_garland boolean NOT NULL DEFAULT true,
 decor_lights boolean NOT NULL DEFAULT true,decor_background boolean NOT NULL DEFAULT true,
 decor_level text NOT NULL DEFAULT 'balanced' CHECK(decor_level IN ('subtle','balanced','festive')),
 name text NOT NULL,theme text NOT NULL CHECK(theme IN ('christmas','newyear','valentine','mother','father','women','spring','anniversary','custom')),
 palette jsonb NOT NULL,priority integer NOT NULL DEFAULT 0 CHECK(priority BETWEEN 0 AND 100),
 archived boolean NOT NULL DEFAULT false,kicker text NOT NULL DEFAULT '',top_key text,side_key text,
 music_mode text NOT NULL DEFAULT 'off' CHECK(music_mode IN ('inherit','off','custom')),
 music_key text,music_title text NOT NULL DEFAULT 'Música ambiental',music_volume smallint NOT NULL DEFAULT 15 CHECK(music_volume BETWEEN 0 AND 50),music_loop boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS seasonal_control (
 id integer PRIMARY KEY CHECK(id=1),mode text NOT NULL DEFAULT 'auto' CHECK(mode IN ('auto','manual','off')),
 profile_id integer,updated_at timestamptz NOT NULL DEFAULT now(),CHECK(mode<>'manual' OR profile_id IS NOT NULL)
);
INSERT INTO seasonal_control(id) VALUES(1) ON CONFLICT DO NOTHING;
CREATE OR REPLACE VIEW all_seasonal_profiles AS
 SELECT id,enabled,start_date,end_date,title,subtitle,motion,hero_key,portrait_key,square_key,updated_at,background_key,decor_enabled,decor_candy,decor_garland,decor_lights,decor_background,decor_level,name,theme,palette,priority,archived,kicker,top_key,side_key,music_mode,music_key,music_title,music_volume,music_loop FROM seasonal_design
 UNION ALL
 SELECT id,enabled,start_date,end_date,title,subtitle,motion,hero_key,portrait_key,square_key,updated_at,background_key,decor_enabled,decor_candy,decor_garland,decor_lights,decor_background,decor_level,name,theme,palette,priority,archived,kicker,top_key,side_key,music_mode,music_key,music_title,music_volume,music_loop FROM seasonal_profiles;
CREATE OR REPLACE VIEW effective_season AS
 SELECT p.* FROM all_seasonal_profiles p CROSS JOIN seasonal_control c
 WHERE NOT p.archived AND ((c.mode='manual' AND p.id=c.profile_id) OR
 (c.mode='auto' AND p.enabled AND (now() AT TIME ZONE 'America/La_Paz')::date BETWEEN p.start_date AND p.end_date))
 ORDER BY p.priority DESC,p.start_date DESC,p.id DESC LIMIT 1;

-- V3.7: guided catalogue assistant, no external AI or conversation storage.
CREATE TABLE IF NOT EXISTS beauty_assistant (
 id smallint PRIMARY KEY CHECK(id=1),
 enabled boolean NOT NULL DEFAULT true,
 title text NOT NULL DEFAULT 'Asistente de belleza' CHECK(char_length(title) BETWEEN 1 AND 80),
 greeting text NOT NULL DEFAULT '¡Hola! Encuentra una opción para ti o un detalle especial. ¿Qué estás buscando?' CHECK(char_length(greeting) BETWEEN 1 AND 300),
 show_floating boolean NOT NULL DEFAULT true,
 show_home boolean NOT NULL DEFAULT true,
 max_results smallint NOT NULL DEFAULT 4 CHECK(max_results BETWEEN 2 AND 6),
 updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO beauty_assistant(id) VALUES(1) ON CONFLICT DO NOTHING;

-- V3.8: curated collections, independent of catalogue prices or inventory.
CREATE TABLE IF NOT EXISTS gift_settings (
 id smallint PRIMARY KEY CHECK(id=1),enabled boolean NOT NULL DEFAULT true,
 show_home boolean NOT NULL DEFAULT true,title text NOT NULL DEFAULT 'Regalos y detalles',
 intro text NOT NULL DEFAULT 'Combina tus favoritos y prepara un detalle especial. Andrea te ayudará a confirmar disponibilidad y condiciones.',
 updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO gift_settings(id) VALUES(1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS gift_collections (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 title text NOT NULL CHECK(char_length(title) BETWEEN 1 AND 100),
 description text NOT NULL DEFAULT '' CHECK(char_length(description)<=500),
 occasion text NOT NULL DEFAULT 'especial' CHECK(occasion IN ('especial','navidad','cumpleanos','aniversario','madre','padre','valentin','agradecimiento')),
 published boolean NOT NULL DEFAULT false, archived boolean NOT NULL DEFAULT false,
 featured boolean NOT NULL DEFAULT false,sort_order integer NOT NULL DEFAULT 0 CHECK(sort_order BETWEEN 0 AND 9999),
 start_date date,end_date date,season_id integer,
 cover_key text,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK(start_date IS NULL OR end_date IS NULL OR end_date>=start_date)
);
CREATE TABLE IF NOT EXISTS gift_collection_items (
 collection_id bigint NOT NULL REFERENCES gift_collections(id) ON DELETE CASCADE,
 post_id bigint NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
 position smallint NOT NULL CHECK(position BETWEEN 1 AND 12),
 PRIMARY KEY(collection_id,post_id),UNIQUE(collection_id,position)
);
CREATE INDEX IF NOT EXISTS gift_collection_items_post_idx ON gift_collection_items(post_id);
CREATE INDEX IF NOT EXISTS gift_collections_public_idx ON gift_collections(featured DESC,sort_order,id) WHERE published AND NOT archived;
CREATE OR REPLACE VIEW visible_gift_collections AS
 SELECT c.* FROM gift_collections c WHERE c.published AND NOT c.archived
 AND (c.start_date IS NULL OR c.start_date<=(now() AT TIME ZONE 'America/La_Paz')::date)
 AND (c.end_date IS NULL OR c.end_date>=(now() AT TIME ZONE 'America/La_Paz')::date)
 AND (c.season_id IS NULL OR EXISTS(SELECT 1 FROM effective_season e WHERE e.id=c.season_id))
 AND EXISTS(SELECT 1 FROM gift_settings WHERE id=1 AND enabled)
 AND EXISTS(SELECT 1 FROM gift_collection_items i WHERE i.collection_id=c.id)
 AND NOT EXISTS(SELECT 1 FROM gift_collection_items i LEFT JOIN visible_posts p ON p.id=i.post_id AND p.kind IN ('product','promotion') WHERE i.collection_id=c.id AND p.id IS NULL);

-- V3.9: opt-in TOTP, single-use recovery codes, individually revocable sessions.
ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_cipher text;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_pending text;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_pending_until timestamptz;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_last_step bigint NOT NULL DEFAULT -1;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS recovery_hashes text[] NOT NULL DEFAULT ARRAY[]::text[];
ALTER TABLE admins ADD COLUMN IF NOT EXISTS login_failures integer NOT NULL DEFAULT 0;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS login_window timestamptz;
CREATE TABLE IF NOT EXISTS admin_sessions(
 id uuid PRIMARY KEY,admin_id integer NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
 session_version integer NOT NULL,device text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT now(),last_seen timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS admin_sessions_user_idx ON admin_sessions(admin_id,created_at DESC);
CREATE INDEX IF NOT EXISTS admin_sessions_expiry_idx ON admin_sessions(expires_at);

-- V4.0: report visits to the gift studio separately, preserve historical counters.
DO $gifts_analytics$
BEGIN
 IF EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='analytics_daily'::regclass AND conname='analytics_daily_page_check' AND pg_get_constraintdef(oid) NOT LIKE '%gifts%') THEN
  ALTER TABLE analytics_daily DROP CONSTRAINT analytics_daily_page_check;
  ALTER TABLE analytics_daily ADD CONSTRAINT analytics_daily_page_check CHECK(page IN ('home','catalog','magazine','memories','product','other','reels','team','gifts'));
 END IF;
END $gifts_analytics$;

-- V4.3 — Perfume Finder. Metadata is optional and never changes product content.
CREATE TABLE IF NOT EXISTS perfume_finder_settings(
 id integer PRIMARY KEY CHECK(id=1),
 enabled boolean NOT NULL DEFAULT true,show_home boolean NOT NULL DEFAULT true,show_catalog boolean NOT NULL DEFAULT true,
 title text NOT NULL DEFAULT 'Descubre tu perfume ideal' CHECK(length(title) BETWEEN 1 AND 80),
 intro text NOT NULL DEFAULT 'Encuentra fragancias según tus gustos y la información disponible en el catálogo.' CHECK(length(intro) BETWEEN 1 AND 300),
 max_results integer NOT NULL DEFAULT 4 CHECK(max_results BETWEEN 2 AND 6),
 updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO perfume_finder_settings(id) VALUES(1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS perfume_profiles(
 post_id bigint PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
 aromas text[] NOT NULL DEFAULT ARRAY[]::text[] CHECK(aromas <@ ARRAY['citrus','woody','floral','sweet','herbal','aquatic','spicy','amber']::text[]),
 audiences text[] NOT NULL DEFAULT ARRAY[]::text[] CHECK(audiences <@ ARRAY['men','women','unisex']::text[]),
 occasions text[] NOT NULL DEFAULT ARRAY[]::text[] CHECK(occasions <@ ARRAY['daily','work','evening','special']::text[]),
 source text NOT NULL CHECK(length(source) BETWEEN 5 AND 500),
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK(cardinality(aromas)+cardinality(audiences)+cardinality(occasions)>0)
);

-- Private consultant sample list, separate from public posts.
CREATE TABLE IF NOT EXISTS consultant_samples(
 code text PRIMARY KEY CHECK(code ~ '^[0-9]{5}$'),
 group_name text NOT NULL CHECK(group_name IN ('Perfumes','Piel','Solares')),
 section text NOT NULL CHECK(section IN ('Femeninos','Masculinos','Cuidado personal','Tratamiento','Protección solar')),
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 150),
 presentation text NOT NULL CHECK(length(presentation) BETWEEN 1 AND 40),
 sort_order integer NOT NULL DEFAULT 0,
 photo bytea CHECK(photo IS NULL OR octet_length(photo)<=1048576),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS consultant_sample_rates(
 group_name text PRIMARY KEY CHECK(group_name IN ('Perfumes','Piel','Solares')),
 unit_price numeric(10,2) NOT NULL CHECK(unit_price>=0),
 bulk_price numeric(10,2) NOT NULL CHECK(bulk_price>=0),
 bulk_min integer NOT NULL CHECK(bulk_min>=2)
);

-- Demonstrators: publication controls and original PNG support.
ALTER TABLE consultant_samples ADD COLUMN IF NOT EXISTS published boolean NOT NULL DEFAULT false;
ALTER TABLE consultant_samples ADD COLUMN IF NOT EXISTS photo_mime text NOT NULL DEFAULT 'image/webp';
CREATE TABLE IF NOT EXISTS consultant_sample_settings(
 id integer PRIMARY KEY CHECK(id=1),
 enabled boolean NOT NULL DEFAULT true,show_home boolean NOT NULL DEFAULT true,show_catalog boolean NOT NULL DEFAULT true,
 title text NOT NULL DEFAULT 'Descubre nuestros mostradores' CHECK(length(title) BETWEEN 1 AND 100),
 intro text NOT NULL DEFAULT 'Explora muestras de perfumes, cuidado de la piel y protección solar. Consulta con Andrea las condiciones y disponibilidad.' CHECK(length(intro) BETWEEN 1 AND 350),
 updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO consultant_sample_settings(id) VALUES(1) ON CONFLICT DO NOTHING;

-- Correct the default label; preserve customized titles.
ALTER TABLE consultant_sample_settings ALTER COLUMN title SET DEFAULT 'Descubre nuestros mostradores';
UPDATE consultant_sample_settings SET title=replace(replace(title,'Demostradores','Mostradores'),'demostradores','mostradores'),updated_at=clock_timestamp() WHERE title LIKE '%demostradores%' OR title LIKE '%Demostradores%';
