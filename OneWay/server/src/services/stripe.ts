interface StripeModule {
  new (secretKey: string, config?: { apiVersion?: string }): {
    v2: { core: {
      events: { retrieve(id: string, input?: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>> };
      accounts: { create(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>; retrieve(id: string, input?: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>; };
      accountLinks: { create(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>> };
    } };
    applicationFees: { retrieve(id: string, input?: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>; createRefund(id:string,input:Record<string,unknown>,options?:Record<string,unknown>):Promise<Record<string,any>> };
    events: { retrieve(id: string, input?: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>> };
    accounts: {
      create(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
      retrieve(id?: string): Promise<Record<string, any>>;
    };
    accountLinks: {
      create(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
    };
    loginLinks?: {
      create(account: string, input?: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
    };
    billingPortal?: {
      sessions: {
        create(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
      };
    };
    customers: {
      create(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
      retrieve(id: string, input?: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
    };
    checkout: {
      sessions: {
        create(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<{
          id: string;
          url: string | null;
        }>;
        retrieve(id: string, input?: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
        expire(id: string, input?: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
      };
    };
    prices: {
      retrieve(id: string, input?: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
    };
    paymentIntents: {
      create(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
      retrieve(id: string, input?: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
      cancel(id: string, input?: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
    };
    refunds: {
      create(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
    };
    transfers?: {
      create(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
      retrieve(id: string, options?: Record<string, unknown>): Promise<Record<string, any>>;
    };
    setupIntents: {
      create(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
    };
    subscriptions: {
      create(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
      retrieve(id: string, input?: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
      update(id: string, input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
    };
    subscriptionSchedules: {
      create(input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
      retrieve(id: string, input?: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
      update(id: string, input: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, any>>;
    };
    webhooks: {
      constructEvent(payload: string | Buffer, signature: string, secret: string): Record<string, any>;
    };
    parseEventNotification(payload: string | Buffer, signature: string, secret: string): Record<string, any>;
  };
}

let stripeCtor: StripeModule | null | undefined;

function loadStripe(): StripeModule | null {
  if (stripeCtor !== undefined) return stripeCtor;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    stripeCtor = require("stripe") as StripeModule;
  } catch {
    stripeCtor = null;
  }
  return stripeCtor;
}

export function createStripeClient(): InstanceType<StripeModule> | null {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
  const Stripe = loadStripe();
  if (!secretKey || !Stripe || !stripeKeyMatchesEnvironment(secretKey)) return null;
  return new Stripe(secretKey);
}

export function stripeConfigured(): boolean {
  const key=process.env.STRIPE_SECRET_KEY?.trim();return Boolean(key&&stripeKeyMatchesEnvironment(key));
}

export function stripeKeyMatchesEnvironment(key:string,environment=(process.env.STRIPE_ENV??process.env.STRIPE_ENVIRONMENT??(process.env.NODE_ENV==='production'?'production':'sandbox')).trim().toLowerCase()):boolean{
 if(['production','live'].includes(environment))return /^(sk|rk)_live_/.test(key);
 if(['sandbox','test','development','local'].includes(environment))return /^(sk|rk)_test_/.test(key);
 return false;
}

/** Key renewal never opens public card collection. This is separate from checkout and stored funds. */
export function cardManagementAllowed(env:NodeJS.ProcessEnv=process.env):boolean{
 const mode=(env.STRIPE_ENV??env.STRIPE_ENVIRONMENT??(env.NODE_ENV==='production'?'production':'sandbox')).trim().toLowerCase(),key=env.STRIPE_SECRET_KEY?.trim()??'';
 if(!stripeKeyMatchesEnvironment(key,mode))return false;
 return ['production','live'].includes(mode)?env.ONEWAY_CARD_MANAGEMENT_ENABLED==='true':true;
}
