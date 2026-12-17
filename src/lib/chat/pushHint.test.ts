import { describe, expect, it } from "vitest";
import { chatPushHintFromPayload } from "@/lib/chat/pushHint";

const CONV = "11111111-1111-4111-8111-111111111111";
const MSG = "22222222-2222-4222-8222-222222222222";

describe("chatPushHintFromPayload", () => {
  it("czyta identyfikatory z payloadu czatu", () => {
    expect(
      chatPushHintFromPayload({
        conversationId: CONV,
        messageId: MSG,
        url: `/#/czat/${CONV}`,
      }),
    ).toEqual({ conversationId: CONV, messageId: MSG });
  });

  it("wyciąga rozmowę ze starego adresu, gdy nie ma pól", () => {
    expect(chatPushHintFromPayload({ url: `https://dodo-c39.pages.dev/#/czat/${CONV}` })).toEqual({
      conversationId: CONV,
      messageId: null,
    });
  });

  it("ignoruje push tablicy i śmieci", () => {
    expect(chatPushHintFromPayload({ url: "/#/tablice/a/b" })).toBeNull();
    expect(chatPushHintFromPayload({ conversationId: "nie-uuid" })).toBeNull();
    expect(chatPushHintFromPayload(null)).toBeNull();
  });
});
