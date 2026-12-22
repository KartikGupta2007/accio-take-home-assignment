CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name text NOT NULL,
  email text UNIQUE,
  password_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id uuid PRIMARY KEY REFERENCES users (id),
  lat float8 NOT NULL,
  lng float8 NOT NULL,
  prep_minutes int NOT NULL DEFAULT 15
);

CREATE TABLE IF NOT EXISTS riders (
  id uuid PRIMARY KEY REFERENCES users (id),
  capacity int NOT NULL CHECK (capacity > 0)
);

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users (id),
  restaurant_id uuid NOT NULL REFERENCES restaurants (id),
  rider_id uuid REFERENCES riders (id),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'PAID', 'REFUND_DUE')),
  items jsonb NOT NULL,
  total numeric(12, 2) NOT NULL CHECK (total > 0),
  drop_lat float8 NOT NULL,
  drop_lng float8 NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  promised_at timestamptz NOT NULL,
  next_dispatch_at timestamptz,
  placed_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  accepted_at timestamptz,
  ready_at timestamptz,
  assigned_at timestamptz,
  picked_up_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  UNIQUE (customer_id, idempotency_key),
  CHECK (status NOT IN ('PICKED_UP', 'DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS orders_restaurant ON orders (restaurant_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider ON orders (rider_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_active ON orders (rider_id) WHERE status IN ('READY', 'PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (next_dispatch_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_placed ON orders (placed_at);

CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders (id),
  rider_id uuid NOT NULL REFERENCES riders (id),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED', 'ABANDONED')),
  distance_m int NOT NULL,
  surge numeric(3, 2) NOT NULL DEFAULT 1,
  batched boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  resolved_at timestamptz
);
-- ABANDONED came later: databases from before it need the wider check.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'offers_status_check' AND pg_get_constraintdef(oid) LIKE '%ABANDONED%') THEN
    ALTER TABLE offers DROP CONSTRAINT offers_status_check, ADD CONSTRAINT offers_status_check
      CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED', 'ABANDONED'));
  END IF;
END $$;
-- The database itself refuses a second live offer or a second winner for one order.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id);
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_expiry ON offers (expires_at) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS payment_events (
  id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders (id),
  type text NOT NULL,
  amount numeric(12, 2) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
