import React, { useMemo, useState } from 'react';
import { makeStyles } from '@material-ui/core/styles';
import {
  Box,
  Button,
  IconButton,
  TextField,
  Typography,
} from '@material-ui/core';
import { useApi, discoveryApiRef } from '@backstage/core-plugin-api';
import type {
  IdentityApi,
  SignInPageProps,
} from '@backstage/core-plugin-api';
import {
  ResponseError,
} from '@backstage/errors';
import {
  Visibility,
  VisibilityOff,
  PersonOutline,
  LockOutlined,
  Explore,
  Code,
  FlightTakeoff,
} from '@material-ui/icons';

type LdapSignInPageProps = SignInPageProps & {
  provider: string;
  onSignInError?: (error: Error) => void;
};

// ── Session schema mirroring the original plugin ─────────────
interface LdapSession {
  profile: {
    email?: string;
    displayName?: string;
    picture?: string;
  };
  backstageIdentity: {
    token: string;
    identity: {
      type: 'user';
      userEntityRef: string;
      ownershipEntityRefs: string[];
    };
  };
}

const DEFAULTS = {
  // The amount of time between token refreshes, if we fail to get an actual
  // value out of the exp claim
  defaultTokenExpiryMillis: 5 * 60 * 1e3,
  // The amount of time before the actual expiry of the Backstage token, that we
  // shall start trying to get a new one
  tokenExpiryMarginMillis: 5 * 60 * 1e3,
};

function tokenToExpiry(jwtToken: string | undefined): Date {
  const fallback = new Date(Date.now() + DEFAULTS.defaultTokenExpiryMillis);
  if (!jwtToken) {
    return fallback;
  }
  const [_header, rawPayload, _signature] = jwtToken.split('.');
  const payload = JSON.parse(atob(rawPayload));
  if (typeof payload.exp !== 'number') {
    return fallback;
  }
  return new Date(payload.exp * 1e3 - DEFAULTS.tokenExpiryMarginMillis);
}

/**
 * Complete IdentityApi implementation mirroring the original plugin's
 * LdapSignInIdentity, so the user profile and all identity-dependent
 * features behave exactly as before.
 */
class LdapSessionIdentity implements IdentityApi {
  private readonly options: {
    provider: string;
    discoveryApi: any;
  };
  private readonly abortController: AbortController;
  private state:
    | { type: 'empty' }
    | { type: 'active'; session: LdapSession; expiresAt: Date }
    | { type: 'failed'; error: Error }
    | {
        type: 'fetching';
        promise: Promise<LdapSession>;
        previous?: LdapSession;
      } = { type: 'empty' };

  constructor(options: { provider: string; discoveryApi: any }) {
    this.options = options;
    this.abortController = new AbortController();
  }

  // ── IdentityApi ─────────────────────────────────────────
  getUserId(): string {
    const { backstageIdentity } = this.getSessionSync();
    const ref = backstageIdentity.identity.userEntityRef;
    const match = /^([^:/]+:)?([^:/]+\/)?([^:/]+)$/.exec(ref);
    if (!match) {
      throw new TypeError(`Invalid user entity reference "${ref}"`);
    }
    return match[3];
  }

  async getIdToken(): Promise<string | undefined> {
    const session = await this.getSessionAsync();
    return session.backstageIdentity.token;
  }

  getProfile(): { email?: string; displayName?: string; picture?: string } {
    const session = this.getSessionSync();
    return session.profile;
  }

  async getProfileInfo(): Promise<{
    email?: string;
    displayName?: string;
    picture?: string;
  }> {
    const session = await this.getSessionAsync();
    return session.profile;
  }

  async getBackstageIdentity(): Promise<{
    type: 'user';
    userEntityRef: string;
    ownershipEntityRefs: string[];
  }> {
    const session = await this.getSessionAsync();
    return session.backstageIdentity.identity;
  }

  async getCredentials(): Promise<{ token?: string }> {
    const session = await this.getSessionAsync();
    return {
      token: session.backstageIdentity.token,
    };
  }

  async signOut(): Promise<void> {
    this.abortController.abort();
    const token = await this.getIdToken();
    const baseUrl = await this.options.discoveryApi.getBaseUrl('auth');
    await fetch(`${baseUrl}/${this.options.provider}/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ token }),
    });
  }

// ── Public login entry point ────────────────────────────
  login(auth: { username: string; password: string }): Promise<LdapSession> {
    return this.loginAsync(auth);
  }

  // ── Internal session state ──────────────────────────────
  private getSessionSync(): LdapSession {
    if (this.state.type === 'active') {
      return this.state.session;
    } else if (this.state.type === 'fetching' && this.state.previous) {
      return this.state.previous;
    }
    throw new Error('No session available. Try reloading your browser page.');
  }

  private async getSessionAsync(forceRefresh?: boolean): Promise<LdapSession> {
    if (this.state.type === 'fetching') {
      return this.state.promise;
    } else if (
      this.state.type === 'active' &&
      new Date() < this.state.expiresAt &&
      !forceRefresh
    ) {
      return this.state.session;
    }
    return this.loginAsync();
  }

  private async loginAsync(auth?: {
    username: string;
    password: string;
  }): Promise<LdapSession> {
    if (this.state.type === 'fetching') {
      return this.state.promise;
    } else if (
      this.state.type === 'active' &&
      new Date() < this.state.expiresAt
    ) {
      return this.state.session;
    }

    const previous =
      this.state.type === 'active' ? this.state.session : undefined;
    const promise = (auth ? this.fetchSessionWithAuth(auth) : this.fetchSession())
      .then(
        (session): LdapSession => {
          this.state = {
            type: 'active',
            session,
            expiresAt: tokenToExpiry(session.backstageIdentity.token),
          };
          return session;
        },
        (error: Error) => {
          this.state = {
            type: 'failed',
            error,
          };
          throw error;
        },
      );

    this.state = {
      type: 'fetching',
      promise,
      previous,
    };
    return promise;
  }

  private async fetchSessionWithAuth(auth: {
    username: string;
    password: string;
  }): Promise<LdapSession> {
    const baseUrl = await this.options.discoveryApi.getBaseUrl('auth');

    const response = await fetch(
      `${baseUrl}/${this.options.provider}/refresh`,
      {
        method: 'POST',
        signal: this.abortController.signal,
        headers: {
          'x-requested-with': 'XMLHttpRequest',
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify(auth),
      },
    );

    if (!response.ok) {
      throw await ResponseError.fromResponse(response);
    }

    return (await response.json()) as LdapSession;
  }

  private async fetchSession(): Promise<LdapSession> {
    const baseUrl = await this.options.discoveryApi.getBaseUrl('auth');

    const response = await fetch(
      `${baseUrl}/${this.options.provider}/refresh`,
      {
        method: 'POST',
        signal: this.abortController.signal,
        headers: { 'x-requested-with': 'XMLHttpRequest' },
        credentials: 'include',
      },
    );

    if (!response.ok) {
      throw await ResponseError.fromResponse(response);
    }

    return (await response.json()) as LdapSession;
  }
}

const useStyles = makeStyles({
  root: {
    position: 'fixed',
    inset: 0,
    display: 'flex',
    alignItems: 'stretch',
    color: '#FFFFFF',
    fontFamily:
      '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
  },
  // ── Left branding panel ───────────────────────────────
  brand: {
    flex: '1 1 52%',
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    padding: '56px 64px',
    overflow: 'hidden',
    background:
      'linear-gradient(135deg, #0E1633 0%, #121B3F 55%, #1A224B 100%)',
    '&::before': {
      content: '""',
      position: 'absolute',
      inset: 0,
      backgroundImage:
        'linear-gradient(rgba(255,255,255,0.05) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.05) 1px, transparent 1px)',
      backgroundSize: '72px 72px',
      opacity: 0.5,
      pointerEvents: 'none',
    },
    '&::after': {
      content: '""',
      position: 'absolute',
      top: '-20%',
      right: '-10%',
      width: '70%',
      height: '70%',
      background:
        'radial-gradient(circle, rgba(74, 105, 189, 0.35) 0%, rgba(74, 105, 189, 0) 70%)',
      pointerEvents: 'none',
    },
  },
  brandInner: {
    position: 'relative',
    zIndex: 1,
    maxWidth: 520,
  },
  logoRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 14,
    marginBottom: 40,
  },
  logoMark: {
    width: 44,
    height: 44,
    borderRadius: 12,
    background: 'linear-gradient(135deg, #9C182F 0%, #B82038 100%)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 18,
    fontWeight: 800,
    color: '#FFFFFF',
    boxShadow: '0 8px 20px rgba(156, 24, 47, 0.4)',
  },
  logoText: {
    fontSize: 20,
    fontWeight: 700,
    letterSpacing: '0.02em',
    color: '#FFFFFF',
  },
  brandEyebrow: {
    textTransform: 'uppercase',
    letterSpacing: '0.28em',
    fontSize: 13,
    fontWeight: 800,
    color: 'rgba(255,255,255,0.55)',
    marginBottom: 18,
  },
  brandTitle: {
    fontSize: 52,
    lineHeight: 1.05,
    fontWeight: 800,
    letterSpacing: '-0.02em',
    marginBottom: 20,
  },
  brandTitleAccent: {
    background:
      'linear-gradient(90deg, #A5B8FF 0%, #7E9BFF 50%, #B82038 130%)',
    WebkitBackgroundClip: 'text',
    WebkitTextFillColor: 'transparent',
  },
  brandSubtitle: {
    fontSize: 20,
    lineHeight: 1.5,
    color: 'rgba(255,255,255,0.72)',
    fontWeight: 400,
    marginBottom: 40,
    maxWidth: 460,
  },
featureRow: {
    display: 'flex',
    gap: 16,
    flexWrap: 'wrap',
  },
  featureChip: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 2,
    padding: '18px 20px',
    borderRadius: 16,
    background: 'rgba(255,255,255,0.08)',
    border: '1px solid rgba(255,255,255,0.16)',
    backdropFilter: 'blur(8px)',
    WebkitBackdropFilter: 'blur(8px)',
    color: '#E8EEFF',
    letterSpacing: '0.02em',
    minWidth: 150,
    flex: '1 1 150px',
    transition:
      'background 220ms ease, border-color 220ms ease, transform 220ms ease',
    '&:hover': {
      background: 'rgba(255,255,255,0.12)',
      borderColor: 'rgba(165,184,255,0.4)',
      transform: 'translateY(-2px)',
    },
  },
  featureChipHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    marginBottom: 8,
  },
  featureChipTitle: {
    fontSize: 16,
    fontWeight: 700,
    color: '#FFFFFF',
  },
  featureIcon: {
    fontSize: 20,
    color: '#A5B8FF',
  },
  featureChipDesc: {
    fontSize: 13,
    lineHeight: 1.45,
    color: 'rgba(255,255,255,0.62)',
    fontWeight: 400,
  },
  // ── Right form panel ──────────────────────────────────
  formPanel: {
    flex: '1 1 48%',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    alignItems: 'center',
    padding: '48px 40px',
    background: '#F8F9FB',
    color: '#1C355E',
    position: 'relative',
    overflow: 'auto',
  },
  formInner: {
    width: 'min(100%, 420px)',
    display: 'flex',
    flexDirection: 'column',
  },
  mobileBrand: {
    display: 'none',
    textAlign: 'center',
    marginBottom: 32,
  },
  mobileLogoMark: {
    width: 52,
    height: 52,
    borderRadius: 14,
    margin: '0 auto 14px',
    background: 'linear-gradient(135deg, #9C182F 0%, #B82038 100%)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 20,
    fontWeight: 800,
    color: '#FFFFFF',
  },
  mobileLogoTxt: {
    fontSize: 22,
    fontWeight: 800,
    color: '#1C355E',
  },
  welcomeTitle: {
    fontSize: 34,
    fontWeight: 800,
    letterSpacing: '-0.02em',
    color: '#1C355E',
    marginBottom: 8,
  },
  welcomeSubtitle: {
    fontSize: 16,
    color: '#5A6B7D',
    marginBottom: 36,
  },
  label: {
    color: '#1C355E',
    textTransform: 'uppercase',
    fontWeight: 700,
    letterSpacing: '0.06em',
    fontSize: 12,
    marginBottom: 8,
    display: 'block',
  },
  asterisk: {
    color: '#9C182F',
    marginLeft: 4,
  },
  input: {
    marginBottom: 22,
    '& .MuiInputBase-root': {
      minHeight: 56,
      borderRadius: 12,
      backgroundColor: '#FFFFFF',
      color: '#1C355E',
      border: '1px solid #E2E8F0',
      transition:
        'border-color 220ms ease, box-shadow 220ms ease, background-color 220ms ease',
      boxShadow: '0 1px 2px rgba(28, 53, 94, 0.04)',
    },
    '& .MuiInputBase-root:hover': {
      borderColor: '#4A69BD',
      backgroundColor: '#FFFFFF',
    },
    '& .Mui-focused.MuiInputBase-root': {
      borderColor: '#4A69BD',
      boxShadow: '0 0 0 3px rgba(74, 105, 189, 0.16)',
      backgroundColor: '#FFFFFF',
    },
    '& .MuiOutlinedInput-notchedOutline': {
      border: 'none',
    },
    '& .MuiInputBase-input': {
      padding: '15px 16px',
      fontSize: 16,
      lineHeight: 1.2,
    },
    '& .MuiInputBase-input::placeholder': {
      color: '#A0AEC0',
      opacity: 1,
    },
  },
  adornment: {
    color: '#8FA3BC',
    marginRight: 8,
    display: 'flex',
    alignItems: 'center',
  },
  iconButton: {
    color: '#8FA3BC',
  },
  button: {
    width: '100%',
    height: 56,
    marginTop: 8,
    borderRadius: 12,
    background: 'linear-gradient(90deg, #1C355E 0%, #2A4A73 100%)',
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: 700,
    letterSpacing: '0.04em',
    textTransform: 'none',
    boxShadow: '0 10px 20px rgba(28, 53, 94, 0.28)',
    transition:
      'transform 200ms ease, box-shadow 200ms ease, filter 200ms ease',
    '&:hover': {
      background: 'linear-gradient(90deg, #2A4A73 0%, #3D5F8A 100%)',
      boxShadow: '0 12px 24px rgba(28, 53, 94, 0.34)',
      transform: 'translateY(-1px)',
    },
    '&:active': {
      transform: 'translateY(0)',
    },
    '&:disabled': {
      background: 'linear-gradient(90deg, #2A4A73 0%, #3D5F8A 100%)',
      color: 'rgba(255,255,255,0.7)',
    },
  },
  helpRow: {
    marginTop: 28,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    fontSize: 14,
    color: '#5A6B7D',
  },
  helpLink: {
    color: '#4A69BD',
    fontWeight: 600,
    textDecoration: 'none',
    cursor: 'pointer',
    '&:hover': {
      textDecoration: 'underline',
    },
  },
footer: {
    position: 'absolute',
    bottom: 24,
    left: 0,
    right: 0,
    textAlign: 'center',
    fontSize: 13,
    color: '#A0AEC0',
  },
  errorBox: {
    marginBottom: 16,
    padding: '12px 14px',
    borderRadius: 10,
    background: '#FDECEC',
    border: '1px solid #F5C2C2',
    color: '#9C182F',
    fontSize: 14,
  },
  '@media (max-width: 860px)': {
    root: {
      flexDirection: 'column',
    },
    brand: {
      display: 'none',
    },
    formPanel: {
      flex: '1 1 auto',
      justifyContent: 'center',
      padding: '32px 24px',
    },
    mobileBrand: {
      display: 'block',
    },
  },
});

export const LdapSignInPage = (props: LdapSignInPageProps) => {
  const classes = useStyles();
  const discoveryApi = useApi(discoveryApiRef);
  const identity = useMemo(
    () => new LdapSessionIdentity({ provider: 'ldap', discoveryApi }),
    [discoveryApi],
  );

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await identity.login({ username, password });
      props.onSignInSuccess(identity);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign in failed');
      props.onSignInError?.(err as Error);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Box className={classes.root}>
      {/* ── Left branding panel ── */}
      <Box className={classes.brand}>
        <Box className={classes.brandInner}>
          <Box className={classes.logoRow}>
            <Box className={classes.logoMark}>G</Box>
            <Typography component="span" className={classes.logoText}>
              Platform Portal
            </Typography>
          </Box>

          <Typography component="p" className={classes.brandEyebrow}>
            Platform / Backstage
          </Typography>
          <Typography component="h1" className={classes.brandTitle}>
            Build better.
            <br />
            <span className={classes.brandTitleAccent}>Ship faster.</span>
          </Typography>
          <Typography component="p" className={classes.brandSubtitle}>
            Your engineering platform for services and documentation.
          </Typography>

<Box className={classes.featureRow}>
            <Box className={classes.featureChip}>
              <Box className={classes.featureChipHeader}>
                <Explore className={classes.featureIcon} />
                <Typography component="span" className={classes.featureChipTitle}>
                  Discover
                </Typography>
              </Box>
              <Typography
                component="span"
                className={classes.featureChipDesc}
              >
                Find services &amp; APIs
              </Typography>
            </Box>
            <Box className={classes.featureChip}>
              <Box className={classes.featureChipHeader}>
                <Code className={classes.featureIcon} />
                <Typography component="span" className={classes.featureChipTitle}>
                  Develop
                </Typography>
              </Box>
              <Typography
                component="span"
                className={classes.featureChipDesc}
              >
                Build and test with ease
              </Typography>
            </Box>
            <Box className={classes.featureChip}>
              <Box className={classes.featureChipHeader}>
                <FlightTakeoff className={classes.featureIcon} />
                <Typography component="span" className={classes.featureChipTitle}>
                  Deliver
                </Typography>
              </Box>
              <Typography
                component="span"
                className={classes.featureChipDesc}
              >
                Ship reliably &amp; monitor
              </Typography>
            </Box>
          </Box>
        </Box>
      </Box>

      {/* ── Right form panel ── */}
      <Box className={classes.formPanel}>
        <Box className={classes.formInner}>
          <Box className={classes.mobileBrand}>
            <Box className={classes.mobileLogoMark}>G</Box>
            <Typography component="div" className={classes.mobileLogoTxt}>
              Platform Portal
            </Typography>
          </Box>

          <Typography component="h2" className={classes.welcomeTitle}>
            Welcome back!
          </Typography>
          <Typography component="p" className={classes.welcomeSubtitle}>
            Sign in to continue
          </Typography>

          {error && <Box className={classes.errorBox}>{error}</Box>}

          <form onSubmit={onSubmit} noValidate>
            <label className={classes.label} htmlFor="ldap-username">
              Username<span className={classes.asterisk}>*</span>
            </label>
            <TextField
              id="ldap-username"
              className={classes.input}
              variant="outlined"
              fullWidth
              value={username}
              onChange={event => setUsername(event.target.value)}
              placeholder="your.name"
              autoComplete="username"
              InputProps={{
                startAdornment: (
                  <span className={classes.adornment}>
                    <PersonOutline fontSize="small" />
                  </span>
                ),
              }}
            />

            <label className={classes.label} htmlFor="ldap-password">
              Password<span className={classes.asterisk}>*</span>
            </label>
            <TextField
              id="ldap-password"
              className={classes.input}
              variant="outlined"
              fullWidth
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={event => setPassword(event.target.value)}
              placeholder="••••••••"
              autoComplete="current-password"
              InputProps={{
                startAdornment: (
                  <span className={classes.adornment}>
                    <LockOutlined fontSize="small" />
                  </span>
                ),
                endAdornment: (
                  <IconButton
                    aria-label={
                      showPassword ? 'Hide password' : 'Show password'
                    }
                    onClick={() => setShowPassword(prev => !prev)}
                    edge="end"
                    size="small"
                    className={classes.iconButton}
                  >
                    {showPassword ? (
                      <VisibilityOff fontSize="small" />
                    ) : (
                      <Visibility fontSize="small" />
                    )}
                  </IconButton>
                ),
              }}
            />

            <Button
              type="submit"
              className={classes.button}
              variant="contained"
              color="primary"
              disabled={submitting}
              fullWidth
            >
              {submitting ? 'Signing in…' : 'Login'}
            </Button>
          </form>

          <Box className={classes.helpRow}>
            Need help?
            <a
              className={classes.helpLink}
              href="mailto:platform-support@gspann.com"
            >
              Contact Platform Support
            </a>
          </Box>
        </Box>

        <Typography component="p" className={classes.footer}>
          © 2026 All rights reserved.
        </Typography>
      </Box>
    </Box>
  );
};
