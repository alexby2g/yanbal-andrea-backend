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
