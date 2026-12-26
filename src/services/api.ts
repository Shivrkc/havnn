import axios from "axios";

export const API_BASE_URL =
  (import.meta.env?.VITE_API_URL as string) || "http://localhost:5000/api";

const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    "Content-Type": "application/json",
  },
});

// Automatically attach JWT token
api.interceptors.request.use((config) => {
  const token =
    localStorage.getItem("token") || sessionStorage.getItem("token");

  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }

  return config;
});

const PUBLIC_AUTH_API_PATHS = [
  "/auth/login",
  "/auth/register",
  "/auth/forgot-password",
  "/auth/reset-password",
  "/auth/verify-email",
  "/auth/oauth/exchange",
];

const PUBLIC_APP_ROUTES = new Set([
  "/",
  "/login",
  "/signup",
  "/oauth/callback",
  "/verify-email",
  "/forgot-password",
  "/reset-password",
]);

export function shouldHandleUnauthorizedRedirect(
  requestUrl?: string,
  currentPathname?: string
): boolean {
  const normalizedUrl = (requestUrl || "").split("?")[0];
  if (PUBLIC_AUTH_API_PATHS.some((path) => normalizedUrl.endsWith(path))) {
    return false;
  }
  if (currentPathname && PUBLIC_APP_ROUTES.has(currentPathname)) {
    return false;
  }
  return true;
}

let isRedirectingOn401 = false;

// Centralized 401 handler: clear stale tokens and redirect once from protected routes
api.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error?.response?.status;
    if (status === 401 && typeof window !== "undefined") {
      const requestUrl = error?.config?.url as string | undefined;
      const pathname = window.location.pathname;
      if (shouldHandleUnauthorizedRedirect(requestUrl, pathname)) {
        localStorage.removeItem("token");
        sessionStorage.removeItem("token");
        if (!isRedirectingOn401) {
          isRedirectingOn401 = true;
          window.location.replace("/login");
        }
      }
    }
    return Promise.reject(error);
  }
);

export default api;