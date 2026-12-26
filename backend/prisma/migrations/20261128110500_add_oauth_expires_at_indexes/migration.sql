-- CreateIndex
CREATE INDEX "OAuthExchange_expiresAt_idx" ON "public"."OAuthExchange"("expiresAt");

-- CreateIndex
CREATE INDEX "OAuthState_expiresAt_idx" ON "public"."OAuthState"("expiresAt");
