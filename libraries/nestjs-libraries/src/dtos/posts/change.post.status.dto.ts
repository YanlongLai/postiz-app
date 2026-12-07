import { IsBoolean, IsIn, IsOptional } from 'class-validator';

export class ChangePostStatusDto {
  @IsIn(['draft', 'schedule'])
  status: 'draft' | 'schedule';

  // DappGo patch: explicit opt-in to publish an already-PUBLISHED post again;
  // without it `schedule` on a published post is rejected with a 400
  @IsOptional()
  @IsBoolean()
  republish?: boolean;
}
