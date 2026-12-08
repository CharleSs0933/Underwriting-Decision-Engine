-- The runner owns the transaction. Business guards use a separate advisory-lock namespace.

CREATE TABLE public.users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT users_email_valid CHECK (email !~ '^[[:space:]]|[[:space:]]$' AND email ~ '[^[:space:]]'),
  CONSTRAINT users_password_hash_valid CHECK (password_hash ~ '[^[:space:]]'),
  CONSTRAINT users_role_valid CHECK (role IN ('APPLICANT', 'UNDERWRITER', 'ADMIN')),
  CONSTRAINT users_timestamps_valid CHECK (
    isfinite(created_at) AND isfinite(updated_at) AND updated_at >= created_at
  )
);
CREATE UNIQUE INDEX users_email_unique ON public.users (lower(email));

CREATE TABLE public.applications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  submitted_by UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  product_code TEXT NOT NULL,
  currency VARCHAR(3) NOT NULL,
  applicant_name TEXT NOT NULL,
  date_of_birth DATE NOT NULL,
  employment_status TEXT NOT NULL,
  monthly_income NUMERIC(18,2) NOT NULL,
  monthly_debt_payments NUMERIC(18,2) NOT NULL,
  requested_amount NUMERIC(18,2) NOT NULL,
  term_months INTEGER NOT NULL,
  credit_score INTEGER NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT applications_product_valid CHECK (product_code ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  CONSTRAINT applications_currency_valid CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT applications_name_valid CHECK (applicant_name ~ '[^[:space:]]'),
  CONSTRAINT applications_birth_date_valid CHECK (
    isfinite(date_of_birth) AND isfinite(submitted_at)
    AND date_of_birth < (submitted_at AT TIME ZONE 'UTC')::date
  ),
  CONSTRAINT applications_employment_valid CHECK (
    employment_status IN ('EMPLOYED', 'SELF_EMPLOYED', 'UNEMPLOYED', 'RETIRED', 'OTHER')
  ),
  CONSTRAINT applications_income_valid CHECK (monthly_income >= 0 AND monthly_income < 'Infinity'::numeric),
  CONSTRAINT applications_debt_valid CHECK (monthly_debt_payments >= 0 AND monthly_debt_payments < 'Infinity'::numeric),
  CONSTRAINT applications_amount_valid CHECK (requested_amount > 0 AND requested_amount < 'Infinity'::numeric),
  CONSTRAINT applications_term_valid CHECK (term_months > 0),
  CONSTRAINT applications_credit_score_valid CHECK (credit_score BETWEEN 0 AND 1000)
);
CREATE INDEX applications_submitter_history ON public.applications (submitted_by, submitted_at DESC, id);

CREATE TABLE public.rule_sets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_code TEXT NOT NULL,
  currency VARCHAR(3) NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  created_by UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  published_at TIMESTAMPTZ,
  archived_at TIMESTAMPTZ,
  CONSTRAINT rule_sets_product_valid CHECK (product_code ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  CONSTRAINT rule_sets_currency_valid CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT rule_sets_version_valid CHECK (version > 0),
  CONSTRAINT rule_sets_product_version_unique UNIQUE (product_code, version),
  CONSTRAINT rule_sets_lifecycle_valid CHECK (
    (status = 'DRAFT' AND published_at IS NULL AND archived_at IS NULL)
    OR (status = 'ACTIVE' AND published_at IS NOT NULL AND archived_at IS NULL)
    OR (status = 'ARCHIVED' AND published_at IS NOT NULL AND archived_at IS NOT NULL)
  ),
  CONSTRAINT rule_sets_timestamps_valid CHECK (
    isfinite(created_at) AND isfinite(updated_at) AND updated_at >= created_at
    AND (published_at IS NULL OR (isfinite(published_at) AND published_at >= created_at))
    AND (archived_at IS NULL OR (isfinite(archived_at) AND archived_at >= published_at))
  )
);
CREATE UNIQUE INDEX rule_sets_one_active_product ON public.rule_sets (product_code) WHERE status = 'ACTIVE';
CREATE INDEX rule_sets_creator ON public.rule_sets (created_by);

CREATE TABLE public.eligibility_criteria (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_set_id UUID NOT NULL REFERENCES public.rule_sets (id) ON DELETE RESTRICT,
  code TEXT NOT NULL,
  value NUMERIC(24,6) NOT NULL,
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT eligibility_criteria_code_valid CHECK (code ~ '[^[:space:]]'),
  CONSTRAINT eligibility_criteria_value_valid CHECK (value >= 0 AND value < 'Infinity'::numeric),
  CONSTRAINT eligibility_criteria_description_valid CHECK (description ~ '[^[:space:]]'),
  CONSTRAINT eligibility_criteria_set_code_unique UNIQUE (rule_set_id, code),
  CONSTRAINT eligibility_criteria_id_set_unique UNIQUE (id, rule_set_id),
  CONSTRAINT eligibility_criteria_timestamps_valid CHECK (
    isfinite(created_at) AND isfinite(updated_at) AND updated_at >= created_at
  )
);

CREATE TABLE public.underwriting_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_set_id UUID NOT NULL REFERENCES public.rule_sets (id) ON DELETE RESTRICT,
  code TEXT NOT NULL,
  description TEXT NOT NULL,
  field TEXT NOT NULL,
  operator TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  failure_decision TEXT NOT NULL,
  expected_value JSONB,
  eligibility_criterion_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT underwriting_rules_code_valid CHECK (code ~ '[^[:space:]]'),
  CONSTRAINT underwriting_rules_description_valid CHECK (description ~ '[^[:space:]]'),
  CONSTRAINT underwriting_rules_field_valid CHECK (
    field IN ('age_years', 'employment_status', 'monthly_income', 'monthly_debt_payments',
              'requested_amount', 'term_months', 'credit_score', 'debt_to_income_ratio')
  ),
  CONSTRAINT underwriting_rules_operator_valid CHECK (operator IN ('EQ', 'NEQ', 'GT', 'GTE', 'LT', 'LTE', 'IN', 'NOT_IN')),
  CONSTRAINT underwriting_rules_priority_valid CHECK (priority >= 0),
  CONSTRAINT underwriting_rules_failure_valid CHECK (failure_decision IN ('REJECTED', 'MANUAL_REVIEW')),
  CONSTRAINT underwriting_rules_operand_exclusive CHECK (
    (expected_value IS NULL) <> (eligibility_criterion_id IS NULL)
  ),
  CONSTRAINT underwriting_rules_operand_shape CHECK (
    CASE WHEN eligibility_criterion_id IS NOT NULL THEN operator NOT IN ('IN', 'NOT_IN')
         WHEN operator IN ('IN', 'NOT_IN') THEN
           CASE WHEN jsonb_typeof(expected_value) = 'array' THEN jsonb_array_length(expected_value) > 0 ELSE FALSE END
         ELSE jsonb_typeof(expected_value) IN ('number', 'string', 'boolean')
    END
  ),
  CONSTRAINT underwriting_rules_set_code_unique UNIQUE (rule_set_id, code),
  CONSTRAINT underwriting_rules_id_set_unique UNIQUE (id, rule_set_id),
  CONSTRAINT underwriting_rules_criterion_same_set FOREIGN KEY (eligibility_criterion_id, rule_set_id)
    REFERENCES public.eligibility_criteria (id, rule_set_id) ON DELETE RESTRICT,
  CONSTRAINT underwriting_rules_timestamps_valid CHECK (
    isfinite(created_at) AND isfinite(updated_at) AND updated_at >= created_at
  )
);
CREATE INDEX underwriting_rules_execution_order ON public.underwriting_rules (rule_set_id, priority, id);
CREATE INDEX underwriting_rules_criterion ON public.underwriting_rules (eligibility_criterion_id, rule_set_id);

CREATE TABLE public.evaluation_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id UUID NOT NULL REFERENCES public.applications (id) ON DELETE RESTRICT,
  rule_set_id UUID NOT NULL REFERENCES public.rule_sets (id) ON DELETE RESTRICT,
  initiated_by UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  decision TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  derived_metrics JSONB NOT NULL,
  evaluated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT evaluation_results_decision_valid CHECK (decision IN ('APPROVED', 'REJECTED', 'MANUAL_REVIEW')),
  CONSTRAINT evaluation_results_engine_valid CHECK (engine_version ~ '[^[:space:]]'),
  CONSTRAINT evaluation_results_metrics_object CHECK (jsonb_typeof(derived_metrics) = 'object'),
  CONSTRAINT evaluation_results_time_valid CHECK (isfinite(evaluated_at)),
  CONSTRAINT evaluation_results_id_set_unique UNIQUE (id, rule_set_id),
  CONSTRAINT evaluation_results_id_actor_unique UNIQUE (id, initiated_by)
);
CREATE INDEX evaluation_results_application_history ON public.evaluation_results (application_id, evaluated_at DESC, id);
CREATE INDEX evaluation_results_policy ON public.evaluation_results (rule_set_id);
CREATE INDEX evaluation_results_actor ON public.evaluation_results (initiated_by);

CREATE TABLE public.rule_evaluation_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  evaluation_id UUID NOT NULL,
  rule_id UUID NOT NULL,
  rule_set_id UUID NOT NULL,
  observed_value JSONB NOT NULL,
  passed BOOLEAN NOT NULL,
  outcome TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT rule_evaluation_results_evaluation_rule_unique UNIQUE (evaluation_id, rule_id),
  CONSTRAINT rule_evaluation_results_evaluation_same_set FOREIGN KEY (evaluation_id, rule_set_id)
    REFERENCES public.evaluation_results (id, rule_set_id) ON DELETE RESTRICT,
  CONSTRAINT rule_evaluation_results_rule_same_set FOREIGN KEY (rule_id, rule_set_id)
    REFERENCES public.underwriting_rules (id, rule_set_id) ON DELETE RESTRICT,
  CONSTRAINT rule_evaluation_results_observed_scalar CHECK (jsonb_typeof(observed_value) IN ('null', 'number', 'string', 'boolean')),
  CONSTRAINT rule_evaluation_results_outcome_valid CHECK (outcome IN ('PASS', 'REJECTED', 'MANUAL_REVIEW') AND passed = (outcome = 'PASS')),
  CONSTRAINT rule_evaluation_results_reason_valid CHECK (reason_code ~ '[^[:space:]]' AND reason ~ '[^[:space:]]'),
  CONSTRAINT rule_evaluation_results_time_valid CHECK (isfinite(created_at))
);
CREATE INDEX rule_evaluation_results_evaluation ON public.rule_evaluation_results (evaluation_id, rule_set_id);
CREATE INDEX rule_evaluation_results_rule ON public.rule_evaluation_results (rule_id, rule_set_id);

CREATE TABLE public.manual_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  evaluation_id UUID NOT NULL UNIQUE REFERENCES public.evaluation_results (id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  reviewer_id UUID REFERENCES public.users (id) ON DELETE RESTRICT,
  resolution TEXT,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at TIMESTAMPTZ,
  CONSTRAINT manual_reviews_resolution_valid CHECK (
    (status = 'PENDING' AND reviewer_id IS NULL AND resolution IS NULL AND reason IS NULL AND resolved_at IS NULL)
    OR (status = 'RESOLVED' AND reviewer_id IS NOT NULL AND resolution IS NOT NULL
        AND resolution IN ('APPROVED', 'REJECTED') AND reason IS NOT NULL AND reason ~ '[^[:space:]]' AND resolved_at IS NOT NULL)
  ),
  CONSTRAINT manual_reviews_timestamps_valid CHECK (
    isfinite(created_at) AND (resolved_at IS NULL OR (isfinite(resolved_at) AND resolved_at >= created_at))
  )
);
CREATE INDEX manual_reviews_pending_queue ON public.manual_reviews (created_at, id) WHERE status = 'PENDING';
CREATE INDEX manual_reviews_reviewer ON public.manual_reviews (reviewer_id);

CREATE TABLE public.audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id UUID REFERENCES public.users (id) ON DELETE RESTRICT,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id UUID NOT NULL,
  request_id UUID,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT audit_logs_action_valid CHECK (action ~ '[^[:space:]]'),
  CONSTRAINT audit_logs_target_valid CHECK (target_type IN ('USER', 'APPLICATION', 'RULE_SET', 'EVALUATION', 'MANUAL_REVIEW')),
  CONSTRAINT audit_logs_metadata_object CHECK (jsonb_typeof(metadata) = 'object'),
  CONSTRAINT audit_logs_time_valid CHECK (isfinite(created_at))
);
CREATE INDEX audit_logs_target_history ON public.audit_logs (target_type, target_id, created_at DESC);
CREATE INDEX audit_logs_actor_history ON public.audit_logs (actor_id, created_at DESC);

CREATE TABLE public.idempotency_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id UUID NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  scope TEXT NOT NULL,
  key VARCHAR(255) NOT NULL,
  request_fingerprint VARCHAR(64) NOT NULL,
  evaluation_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT idempotency_records_scope_valid CHECK (scope ~ '[^[:space:]]'),
  CONSTRAINT idempotency_records_key_valid CHECK (key ~ '[^[:space:]]'),
  CONSTRAINT idempotency_records_fingerprint_valid CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  CONSTRAINT idempotency_records_principal_scope_key_unique UNIQUE (principal_id, scope, key),
  CONSTRAINT idempotency_records_evaluation_actor FOREIGN KEY (evaluation_id, principal_id)
    REFERENCES public.evaluation_results (id, initiated_by) ON DELETE RESTRICT,
  CONSTRAINT idempotency_records_timestamps_valid CHECK (
    isfinite(created_at) AND isfinite(expires_at) AND expires_at > created_at
  )
);
CREATE INDEX idempotency_records_evaluation ON public.idempotency_records (evaluation_id, principal_id);
CREATE INDEX idempotency_records_expiry ON public.idempotency_records (expires_at);

-- Fresh snapshots after advisory-lock waits are essential for the cross-row currency check.
CREATE FUNCTION public.lock_policy_product(product TEXT) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = '25001', MESSAGE = 'Policy writes require READ COMMITTED isolation';
  END IF;
  PERFORM pg_advisory_xact_lock(5588038, hashtext(product));
END;
$$;

CREATE FUNCTION public.guard_rule_set() RETURNS trigger
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.lock_policy_product(NEW.product_code);
  ELSE
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = '25001', MESSAGE = 'Policy writes require READ COMMITTED isolation';
    END IF;
    -- UPDATE/DELETE already hold a row lock: never wait here for a product lock held elsewhere.
    IF NOT pg_try_advisory_xact_lock(5588038, hashtext(OLD.product_code)) THEN
      RAISE EXCEPTION USING ERRCODE = '55P03', MESSAGE = 'Acquire the product lock before changing policy rows';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'DRAFT' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Published policies cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'DRAFT' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'New policies must be drafts';
    END IF;
  ELSE
    IF (NEW.id, NEW.product_code, NEW.currency, NEW.version, NEW.created_by, NEW.created_at)
       IS DISTINCT FROM (OLD.id, OLD.product_code, OLD.currency, OLD.version, OLD.created_by, OLD.created_at) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Policy identity is immutable; create a new draft';
    END IF;
    IF OLD.status = 'DRAFT' THEN
      IF NEW.status NOT IN ('DRAFT', 'ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Invalid draft lifecycle transition';
      END IF;
    ELSIF OLD.status <> 'ACTIVE' OR NEW.status <> 'ARCHIVED'
       OR (to_jsonb(NEW) - ARRAY['status', 'archived_at', 'updated_at'])
          IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'archived_at', 'updated_at']) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Published policy content is immutable';
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM public.rule_sets
             WHERE product_code = NEW.product_code AND currency <> NEW.currency AND id <> NEW.id) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A product must use one currency';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER rule_sets_guard BEFORE INSERT OR UPDATE OR DELETE ON public.rule_sets
FOR EACH ROW EXECUTE FUNCTION public.guard_rule_set();

CREATE FUNCTION public.guard_policy_child() RETURNS trigger
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public AS $$
DECLARE
  parent_id UUID;
  parent_status TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN parent_id := OLD.rule_set_id;
  ELSE parent_id := NEW.rule_set_id;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id, NEW.rule_set_id, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.rule_set_id, OLD.created_at) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Policy child identity is immutable';
  END IF;
  -- A child row may already be locked. Fail instead of reversing parent-before-child lock order.
  SELECT status INTO parent_status FROM public.rule_sets WHERE id = parent_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Policy parent does not exist';
  END IF;
  IF parent_status <> 'DRAFT' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Published policy children are immutable';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
CREATE TRIGGER eligibility_criteria_guard BEFORE INSERT OR UPDATE OR DELETE ON public.eligibility_criteria
FOR EACH ROW EXECUTE FUNCTION public.guard_policy_child();
CREATE TRIGGER underwriting_rules_guard BEFORE INSERT OR UPDATE OR DELETE ON public.underwriting_rules
FOR EACH ROW EXECUTE FUNCTION public.guard_policy_child();

CREATE FUNCTION public.guard_evaluation_insert() RETURNS trigger
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public AS $$
DECLARE
  policy public.rule_sets%ROWTYPE;
  application public.applications%ROWTYPE;
BEGIN
  SELECT * INTO policy FROM public.rule_sets WHERE id = NEW.rule_set_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Evaluation policy does not exist';
  END IF;
  IF policy.status <> 'ACTIVE' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Evaluations require an active published policy';
  END IF;
  SELECT * INTO application FROM public.applications WHERE id = NEW.application_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Evaluation application does not exist';
  END IF;
  IF application.product_code <> policy.product_code OR application.currency <> policy.currency
     OR NEW.evaluated_at < application.submitted_at THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Evaluation inputs do not match the policy or submission time';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER evaluation_results_insert_guard BEFORE INSERT ON public.evaluation_results
FOR EACH ROW EXECUTE FUNCTION public.guard_evaluation_insert();

CREATE FUNCTION public.guard_manual_review() RETURNS trigger
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public AS $$
DECLARE
  automated_decision TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'PENDING' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'New reviews must be pending';
    END IF;
    SELECT decision INTO automated_decision FROM public.evaluation_results WHERE id = NEW.evaluation_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Review evaluation does not exist';
    END IF;
    IF automated_decision <> 'MANUAL_REVIEW' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Only manual-review evaluations can have reviews';
    END IF;
  ELSE
    IF OLD.status <> 'PENDING' OR NEW.status <> 'RESOLVED'
       OR (NEW.id, NEW.evaluation_id, NEW.created_at) IS DISTINCT FROM (OLD.id, OLD.evaluation_id, OLD.created_at) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A pending review can be resolved only once';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER manual_reviews_guard BEFORE INSERT OR UPDATE ON public.manual_reviews
FOR EACH ROW EXECUTE FUNCTION public.guard_manual_review();

CREATE FUNCTION public.reject_history_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Historical records cannot be changed or removed';
END;
$$;
CREATE TRIGGER applications_immutable BEFORE UPDATE OR DELETE ON public.applications
FOR EACH ROW EXECUTE FUNCTION public.reject_history_change();
CREATE TRIGGER evaluation_results_immutable BEFORE UPDATE OR DELETE ON public.evaluation_results
FOR EACH ROW EXECUTE FUNCTION public.reject_history_change();
CREATE TRIGGER rule_evaluation_results_immutable BEFORE UPDATE OR DELETE ON public.rule_evaluation_results
FOR EACH ROW EXECUTE FUNCTION public.reject_history_change();
CREATE TRIGGER audit_logs_immutable BEFORE UPDATE OR DELETE ON public.audit_logs
FOR EACH ROW EXECUTE FUNCTION public.reject_history_change();
CREATE TRIGGER manual_reviews_no_delete BEFORE DELETE ON public.manual_reviews
FOR EACH ROW EXECUTE FUNCTION public.reject_history_change();

-- Row triggers do not see TRUNCATE; block that bypass on history and policy tables too.
CREATE TRIGGER applications_no_truncate BEFORE TRUNCATE ON public.applications
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_history_change();
CREATE TRIGGER evaluation_results_no_truncate BEFORE TRUNCATE ON public.evaluation_results
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_history_change();
CREATE TRIGGER rule_evaluation_results_no_truncate BEFORE TRUNCATE ON public.rule_evaluation_results
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_history_change();
CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON public.audit_logs
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_history_change();
CREATE TRIGGER manual_reviews_no_truncate BEFORE TRUNCATE ON public.manual_reviews
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_history_change();
CREATE TRIGGER rule_sets_no_truncate BEFORE TRUNCATE ON public.rule_sets
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_history_change();
CREATE TRIGGER eligibility_criteria_no_truncate BEFORE TRUNCATE ON public.eligibility_criteria
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_history_change();
CREATE TRIGGER underwriting_rules_no_truncate BEFORE TRUNCATE ON public.underwriting_rules
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_history_change();
