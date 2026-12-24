import { Body, Controller, Get, Header, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import {
  ASSISTANT_MAX_MESSAGE_CHARS,
  ASSISTANT_NOTICE,
  type AssistantReply,
  type AssistantStatus,
} from '@sistema-dental/contracts';
import type { Request } from 'express';
import { Public } from '../auth/auth.decorators';
import { originKey } from '../common/origin-key';
import { AssistantMessageDto } from './assistant.dto';
import { AssistantService } from './assistant.service';
import { AssistantRateLimitGuard } from './rate-limit';

/**
 * Asistente con IA del chat (V-34, PROPUESTA). Este controlador solo existe con
 * `ASSISTANT_ENABLED=true`; apagado, ambas rutas responden 404 como cualquier ruta inexistente.
 * Públicas, como el resto del portal; el POST pasa por el chequeo de `Origin` de toda la API.
 */
@Controller('assistant')
export class AssistantController {
  constructor(private readonly assistant: AssistantService) {}

  @Public()
  @Get()
  @Header('Cache-Control', 'no-store')
  status(): AssistantStatus {
    return {
      enabled: true,
      maxMessageChars: ASSISTANT_MAX_MESSAGE_CHARS,
      notice: ASSISTANT_NOTICE,
    };
  }

  @Public()
  @Post('messages')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @UseGuards(AssistantRateLimitGuard)
  message(@Body() dto: AssistantMessageDto, @Req() req: Request): Promise<AssistantReply> {
    return this.assistant.handle(dto.sessionId, dto.text, originKey(req.ip) ?? 'desconocida');
  }
}
