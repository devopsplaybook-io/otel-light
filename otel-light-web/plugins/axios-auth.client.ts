import { AuthInstallUnauthorizedInterceptor, ExpireSessionIfActive } from "~~/services/AuthInterceptor";

export default defineNuxtPlugin((nuxtApp) => {
  const router = useRouter();
  const removeInterceptor = AuthInstallUnauthorizedInterceptor(() => {
    if (!ExpireSessionIfActive()) {
      return;
    }
    if (router.currentRoute.value.path !== "/settings/profile") {
      router.push("/settings/profile");
    }
  });
  nuxtApp.hook("app:unmounted", removeInterceptor);
});
