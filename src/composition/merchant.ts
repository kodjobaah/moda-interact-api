import type { PrismaClient } from "@prisma/client";
import { MerchantKnowledgeUploadService } from "../merchant/merchant-knowledge/upload.service.js";
import { createMerchantKnowledgeUploadRoutes } from "../merchant/merchant-knowledge/upload.routes.js";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import type { ApiRouteHandler } from "../http/route-handler.js";
import type { WooInstallationAuthenticator } from "../auth/woo-installation/authenticator.js";
import { MerchantBootstrapReadService } from "../merchant/bootstrap/bootstrap-read.service.js";
import { createMerchantBootstrapRoute } from "../merchant/bootstrap/routes.js";
import { MerchantStoreContextService } from "../merchant/store-context/store-context.service.js";
import { createMerchantStoreContextRoute } from "../merchant/store-context/routes.js";
import { MerchantRecoverySummaryService } from "../merchant/recovery-summary/recovery-summary.service.js";
import { createMerchantRecoverySummaryRoute } from "../merchant/recovery-summary/routes.js";
import { MerchantRecoveryPolicyService } from "../merchant/recovery-policy/service.js";
import { createMerchantRecoveryPolicyRoute } from "../merchant/recovery-policy/routes.js";
import { MerchantRecoveryListService } from "../merchant/recoveries/list.service.js";
import type { ReadWooInitialDueTimes } from "../merchant/recoveries/pending-initial-delivery.js";
import { createMerchantRecoveriesRoute } from "../merchant/recoveries/routes.js";
import { MerchantRecoveryDetailService } from "../merchant/recoveries/detail/read.service.js";
import { createMerchantRecoveryDetailRoute } from "../merchant/recoveries/detail/routes.js";
import { MerchantDiscountOffersService } from "../merchant/discount-offers/service.js";
import { createMerchantDiscountOffersRoutes } from "../merchant/discount-offers/routes.js";
import {
  StoreCategoriesReadService,
  commerceEnvironmentForApi,
} from "../merchant/store-categories/store-categories-read.service.js";
import { createStoreCategoriesRoute } from "../merchant/store-categories/routes.js";
import { StoreCategorySelectionService } from "../merchant/store-categories/store-category-selection.service.js";
import { createStoreCategorySelectionRoute } from "../merchant/store-categories/selection-routes.js";
import { MerchantKnowledgeReadService } from "../merchant/merchant-knowledge/read.service.js";
import { createMerchantKnowledgeRoute } from "../merchant/merchant-knowledge/routes.js";
import { MerchantKnowledgeCommandService } from "../merchant/merchant-knowledge/commands.service.js";
import { createMerchantKnowledgeCommandRoute } from "../merchant/merchant-knowledge/commands.routes.js";
import { MerchantFeaturePreferencesService } from "../merchant/feature-preferences/service.js";
import { createMerchantFeaturePreferencesRoute } from "../merchant/feature-preferences/routes.js";
import { MerchantConversationControlService } from "../merchant/conversations/control/service.js";
import { createMerchantConversationControlRoute } from "../merchant/conversations/control/routes.js";
import type { ApiPlatformConfigurationReader } from "../platform-configuration/service.js";
import { createTransactionMessagingSenderFactory } from "../platform-configuration/composition.js";
import { MerchantConversationMessageAdmissionService } from "../merchant/conversations/messages/admission.service.js";
import { MerchantConversationFollowUpService } from "../merchant/conversations/messages/follow-up.service.js";
import { MerchantConversationSendStatusService } from "../merchant/conversations/messages/status.service.js";
import {
  readTranslationInput,
  suggestedReplyLanguage,
  translateConversationText,
} from "../merchant/conversations/messages/translation.js";
import { createMessageTranslationPreview } from "../merchant/message-translation-preview.js";
import { createMerchantConversationMessageRoutes } from "../merchant/conversations/messages/routes.js";
import { MerchantSupportReadService } from "../merchant/support/read.service.js";
import {
  MerchantSupportCommandService,
  type SupportTranslationDispatch,
} from "../merchant/support/commands.service.js";
import { createMerchantSupportRoutes } from "../merchant/support/routes.js";
import { createMerchantUsageHistoryRoute } from "../merchant/usage-history/routes.js";
import { MerchantUsageHistoryService } from "../merchant/usage-history/history.service.js";
import { MerchantPromotionsService } from "../merchant/promotions/service.js";
import { createMerchantPromotionsRoutes } from "../merchant/promotions/routes.js";
import { MerchantAiResponseDelayService } from "../merchant/ai-response-delay/service.js";
import { createMerchantAiResponseDelayRoutes } from "../merchant/ai-response-delay/routes.js";

/** Assemble existing merchant-owned routes once; each route retains its own auth policy. */
export function createMerchantRoutes(options: {
  prisma: PrismaClient;
  authenticator: WooInstallationAuthenticator;
  logger: StructuredLogger;
  environment: string;
  platformConfiguration?: ApiPlatformConfigurationReader;
  supportTranslationDispatch?: SupportTranslationDispatch;
  readWooInitialDueTimes?: ReadWooInitialDueTimes;
}): readonly ApiRouteHandler[] {
  const { prisma, authenticator, logger, environment } = options;
  const commerceEnvironment = commerceEnvironmentForApi(environment);
  const translate = (body: Parameters<typeof translateConversationText>[0]) =>
    translateConversationText(body, async () => {
      if (!options.platformConfiguration)
        throw new Error("translation_unconfigured");
      return options.platformConfiguration.requireGoogleTranslationKey();
    });
  const translatePreview = createMessageTranslationPreview(prisma, translate);
  const transactionSenderFactory = createTransactionMessagingSenderFactory({
    environment,
    logger,
  });
  const knowledgeRead = new MerchantKnowledgeReadService(
    prisma,
    undefined,
    options.platformConfiguration,
  );
  return [
    createMerchantUsageHistoryRoute({
      service: new MerchantUsageHistoryService(prisma),
      authenticator,
      logger,
    }),
    createMerchantPromotionsRoutes({
      service: new MerchantPromotionsService(prisma),
      authenticator,
      logger,
    }),
    createMerchantSupportRoutes({
      read: new MerchantSupportReadService(prisma),
      translate: translatePreview,
      commands: new MerchantSupportCommandService(
        prisma,
        options.supportTranslationDispatch ?? {
          async enqueue() {
            throw new Error("queue_unconfigured");
          },
        },
        logger,
      ),
      authenticator,
      logger,
    }),
    createMerchantConversationMessageRoutes({
      async translationLanguage(shopId, conversationId) {
        const conversation = await prisma.conversation.findFirst({
          where: {
            id: conversationId,
            type: "RECOVERY",
            checkoutRecovery: { shopId },
            OR: [{ shopId }, { shopId: null }],
          },
          select: {
            languageTag: true,
            languageSource: true,
            messages: {
              where: {
                direction: "OUTBOUND",
                senderType: "AUTOMATION",
                providerMessageId: { not: null },
                sentAt: { not: null },
                failedAt: null,
                recoveryOutreachAttempt: {
                  trigger: "INITIAL",
                  checkoutRecovery: { shopId },
                },
              },
              orderBy: [{ sentAt: "desc" }, { id: "desc" }],
              take: 1,
              select: { content: true },
            },
          },
        });
        return conversation
          ? {
              languageTag: suggestedReplyLanguage(
                conversation.languageTag,
                conversation.languageSource,
                conversation.messages[0]?.content ?? null,
              ),
            }
          : null;
      },
      translate,
      async translateMessage(
        shopId,
        conversationId,
        messageId,
        targetLanguage,
      ) {
        const message = await prisma.conversationMessage.findFirst({
          where: {
            id: messageId,
            conversationId,
            direction: "INBOUND",
            senderType: "CUSTOMER",
            OR: [
              { contentType: "TEXT" },
              { contentType: "AUDIO", transcriptionStatus: "COMPLETED" },
            ],
            conversation: {
              type: "RECOVERY",
              checkoutRecovery: { shopId },
              OR: [{ shopId }, { shopId: null }],
            },
          },
          select: { content: true },
        });
        if (!message) return null;
        const body = readTranslationInput({
          text: message.content,
          targetLanguage,
        });
        return body
          ? translatePreview({ kind: "recovery", id: messageId }, body)
          : { text: "", translated: false };
      },
      admission: new MerchantConversationMessageAdmissionService(
        prisma,
        undefined,
        transactionSenderFactory,
      ),
      status: new MerchantConversationSendStatusService(prisma),
      followUp: new MerchantConversationFollowUpService(
        prisma,
        transactionSenderFactory,
      ),
      authenticator,
      logger,
    }),
    createMerchantConversationControlRoute({
      service: new MerchantConversationControlService(prisma),
      authenticator,
      logger,
    }),
    createMerchantKnowledgeCommandRoute({
      service: new MerchantKnowledgeCommandService(prisma, knowledgeRead),
      authenticator,
      logger,
    }),
    createMerchantKnowledgeRoute({
      service: knowledgeRead,
      authenticator,
      logger,
    }),
    createMerchantFeaturePreferencesRoute({
      service: new MerchantFeaturePreferencesService(prisma),
      authenticator,
      logger,
    }),
    createMerchantAiResponseDelayRoutes({
      service: new MerchantAiResponseDelayService(prisma),
      authenticator,
      logger,
    }),
    createMerchantRecoverySummaryRoute({
      service: new MerchantRecoverySummaryService(prisma),
      authenticator,
      logger,
    }),
    createMerchantRecoveryPolicyRoute({
      service: new MerchantRecoveryPolicyService(prisma),
      authenticator,
      logger,
    }),
    createMerchantRecoveriesRoute({
      service: new MerchantRecoveryListService(prisma, undefined, options.readWooInitialDueTimes),
      authenticator,
      logger,
    }),
    createMerchantRecoveryDetailRoute({
      service: new MerchantRecoveryDetailService(prisma),
      authenticator,
      logger,
    }),
    createMerchantDiscountOffersRoutes({
      service: new MerchantDiscountOffersService(prisma),
      authenticator,
      logger,
    }),
    createStoreCategoriesRoute({
      service: new StoreCategoriesReadService(prisma, commerceEnvironment),
      authenticator,
      logger,
    }),
    createStoreCategorySelectionRoute({
      service: new StoreCategorySelectionService(prisma, commerceEnvironment),
      authenticator,
      logger,
    }),
    createMerchantBootstrapRoute({
      service: new MerchantBootstrapReadService(prisma),
      authenticator,
      logger,
    }),
    createMerchantStoreContextRoute({
      service: new MerchantStoreContextService(prisma),
      authenticator,
      logger,
    }),
    createMerchantKnowledgeUploadRoutes({
      service: new MerchantKnowledgeUploadService(prisma, {
        environment,
        ...(options.platformConfiguration
          ? { configuration: options.platformConfiguration }
          : {}),
      }),
      authenticator,
      logger,
    }),
  ];
}
