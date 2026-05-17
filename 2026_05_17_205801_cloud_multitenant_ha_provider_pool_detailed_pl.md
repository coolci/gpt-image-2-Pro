# 云化多租户图片生成平台完整细化方案：多后端 API 负载均衡与故障转移

> **For Hermes:** Use subagent-driven-development skill to implement this plan task-by-task.

**Goal:** 将当前图片生成前端项目重构为云化、多租户、带完整管理后台、支持多个 OpenAI 兼容后端 API 池、负载均衡、故障转移、熔断降级、单 API 故障不影响业务的图片生成平台。

**Architecture:** 用户端与管理后台只访问本平台 API；平台 API 负责鉴权、租户隔离、策略、额度、任务创建；Worker 从队列消费任务，根据租户模型策略选择可用后端 API 池，执行健康检查、权重负载均衡、失败重试、熔断、故障转移；图片保存在本地服务器受控目录或挂载卷，不提供永久直链，所有预览/下载均走后端鉴权接口。

**Tech Stack:** React 19、Vite、Tailwind、TypeScript、React Query、Node.js、Fastify 或 NestJS、PostgreSQL、Prisma、Redis、BullMQ、本地服务器文件存储、JWT/Session Auth、RBAC、多租户隔离、OpenAI 兼容 Responses API、SSE、Docker Compose/Kubernetes。

---

## 1. 总体目标

本方案在已有重构方案基础上进一步细化，重点补齐：

1. 完整产品模块。
2. 完整后端 API 结构。
3. 完整管理后台。
4. 本地服务器安全文件存储。
5. 多个后端 OpenAI 兼容 API 配置。
6. API 池负载均衡。
7. API 故障转移。
8. API 熔断与健康检查。
9. 单 API 故障不影响任务创建和平台业务。
10. 任务级幂等、重试、审计、可观测性。

---

## 2. 关键术语

### 2.1 平台 API

本系统自己的后端 API，例如：

```text
https://your-domain.com/api/v1
```

前端、管理后台、租户用户只访问平台 API。

### 2.2 后端 API / Provider Endpoint

管理员在后台配置的 OpenAI 兼容图片生成接口，例如：

```text
https://api.openai.com/v1
https://api-provider-a.example.com/v1
https://api-provider-b.example.com/v1
https://internal-gateway-1.example.com/v1
```

这些是 Worker 调用的上游 API，不直接暴露给用户端。

### 2.3 Provider Pool

多个 Provider Endpoint 组成的后端 API 池。任务执行时从池中选择一个健康 endpoint。

### 2.4 Model Policy

租户能用哪些模型、哪些 endpoint、权重是多少、失败时是否允许切换。

---

## 3. 总体架构图

```text
用户端 Web                    管理后台 Admin
   │                               │
   ├──────────────┬────────────────┤
                  ▼
             Platform API
                  │
      ┌───────────┼─────────────┐
      │           │             │
  PostgreSQL     Redis        Local Files
  主数据         队列/事件      本地受控存储
      │           │             │
      └───────────┼─────────────┘
                  ▼
               Worker
                  │
                  ▼
           Provider Router
                  │
     ┌────────────┼────────────┬─────────────┐
     ▼            ▼            ▼             ▼
Provider A    Provider B    Provider C    Provider D
OpenAI兼容    OpenAI兼容    OpenAI兼容    OpenAI兼容
Responses     Responses     Responses     Responses
```

---

## 4. 单 API 故障不影响业务的核心设计

### 4.1 任务创建和任务执行解耦

用户创建任务时，不直接调用上游后端 API，而是：

```text
POST /api/v1/image-tasks
  │
  ├─ 校验权限/额度/策略
  ├─ 创建 ImageTask(status=queued)
  ├─ 写入 PostgreSQL
  ├─ 投递 BullMQ 队列
  └─ 立即返回 taskId
```

这样即使所有上游 API 短暂故障，用户端仍可创建任务，任务进入 `queued` 或 `waiting_provider` 状态，不会导致前端业务完全不可用。

### 4.2 Worker 执行时选择健康 endpoint

Worker 消费任务后：

1. 查询任务租户。
2. 查询该租户可用模型策略。
3. 查询模型绑定的 Provider Pool。
4. 从健康 endpoint 中按策略选择一个。
5. 调用失败后按规则切换 endpoint。
6. 若所有 endpoint 不可用，任务进入 `waiting_provider` 或 `failed_retryable`。

### 4.3 Provider Endpoint 健康状态

每个 endpoint 有独立状态：

```text
healthy
unhealthy
degraded
circuit_open
disabled
maintenance
```

状态由以下来源共同决定：

- 定时健康检查。
- 最近请求成功率。
- 最近超时率。
- 最近 429/5xx 错误率。
- 管理员手动启停。
- 熔断器状态。

### 4.4 熔断器

每个 endpoint 独立熔断。

建议规则：

- 连续失败 `N=3` 次，进入 `circuit_open`。
- `circuit_open` 后暂停调度 `60s`。
- 到期后进入 `half_open`，允许少量探测请求。
- 探测成功则恢复 `healthy`。
- 探测失败继续 `circuit_open`，退避时间翻倍，最大 10 分钟。

### 4.5 故障转移

任务调用 endpoint 失败后，根据错误类型决定是否切换：

可切换：

- 网络错误。
- 超时。
- HTTP 408。
- HTTP 429。
- HTTP 500/502/503/504。
- SSE 中断且没有 final image。
- Provider 返回空响应。

不可切换或谨慎切换：

- 参数错误 400。
- 认证错误 401/403。
- 内容安全拒绝。
- 模型不支持该能力。
- 已产生最终图片后失败。

### 4.6 任务幂等

避免故障转移导致重复扣费或重复图片：

- 每个任务有 `taskId`。
- 每次上游调用有 `attemptId`。
- `ImageTaskAttempt` 记录 endpoint、请求 hash、状态、错误。
- 只有第一次成功写入 final output 的 attempt 可以将 task 置为 succeeded。
- 后续重复成功结果忽略或标记 orphan。

---

## 5. 负载均衡策略

### 5.1 支持策略

Provider Pool 支持以下策略：

```ts
type LoadBalanceStrategy =
  | 'weighted_round_robin'
  | 'weighted_random'
  | 'least_latency'
  | 'least_error_rate'
  | 'priority_failover'
  | 'tenant_sticky'
```

### 5.2 weighted_round_robin

适合多个同质量 API：

```text
endpoint A weight=5
endpoint B weight=3
endpoint C weight=2
```

调度比例约为 5:3:2。

### 5.3 priority_failover

适合主备：

```text
endpoint A priority=1 primary
endpoint B priority=2 backup
endpoint C priority=3 backup
```

只有 A 不健康时才用 B，B 不健康用 C。

### 5.4 least_latency

优先使用最近延迟低的 endpoint。需要维护滑动窗口指标：

- p50 latency
- p95 latency
- recent success count
- recent error count

### 5.5 tenant_sticky

同一租户优先固定 endpoint，减少输出风格波动：

```ts
endpoint = hash(tenantId + modelId) % healthyEndpoints.length
```

如果 sticky endpoint 熔断，则故障转移到其它 endpoint。

### 5.6 推荐默认策略

生产默认：

```text
priority_failover + weighted_round_robin fallback
```

含义：

- 优先用高质量主 API。
- 主 API 异常时切到备用 API 池。
- 同优先级内按权重轮询。

---

## 6. 数据库模型细化

### 6.1 ProviderEndpoint

```prisma
model ProviderEndpoint {
  id                 String   @id @default(cuid())
  name               String
  type               String   @default("openai_responses")
  baseUrl            String
  encryptedApiKey    String
  apiKeyLast4        String?
  status             String   @default("active") // active, disabled, maintenance
  healthStatus       String   @default("unknown") // healthy, degraded, unhealthy, circuit_open, unknown
  timeoutSeconds     Int      @default(900)
  supportsStream     Boolean  @default(true)
  supportsMask       Boolean  @default(true)
  supportsInputImage Boolean  @default(true)
  maxConcurrency     Int      @default(5)
  currentConcurrency Int      @default(0)
  weight             Int      @default(1)
  priority           Int      @default(100)
  lastHealthCheckAt  DateTime?
  lastSuccessAt      DateTime?
  lastFailureAt      DateTime?
  failureCount       Int      @default(0)
  circuitOpenedAt    DateTime?
  circuitUntil       DateTime?
  metadata           Json     @default("{}")
  createdAt          DateTime @default(now())
  updatedAt          DateTime @updatedAt

  models             ImageModel[]
  attempts           ImageTaskAttempt[]

  @@index([status, healthStatus])
  @@index([priority, weight])
}
```

### 6.2 ProviderPool

```prisma
model ProviderPool {
  id          String   @id @default(cuid())
  name        String
  strategy    String   @default("priority_failover")
  status      String   @default("active")
  description String?
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt

  endpoints   ProviderPoolEndpoint[]
  models      ImageModel[]
}
```

### 6.3 ProviderPoolEndpoint

```prisma
model ProviderPoolEndpoint {
  id          String   @id @default(cuid())
  poolId      String
  endpointId  String
  enabled     Boolean  @default(true)
  weight      Int      @default(1)
  priority    Int      @default(100)
  maxConcurrency Int   @default(5)
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt

  pool     ProviderPool     @relation(fields: [poolId], references: [id])
  endpoint ProviderEndpoint @relation(fields: [endpointId], references: [id])

  @@unique([poolId, endpointId])
  @@index([poolId, enabled, priority])
}
```

### 6.4 ImageModel

模型绑定 pool，而不是单一 endpoint：

```prisma
model ImageModel {
  id             String   @id @default(cuid())
  poolId         String
  name           String
  model          String
  status         String   @default("active")
  supportsStream Boolean  @default(true)
  supportsMask   Boolean  @default(true)
  maxInputImages Int      @default(8)
  maxOutputCount Int      @default(4)
  allowedSizes   Json     @default("[]")
  allowedFormats Json     @default("[]")
  defaultParams  Json     @default("{}")
  createdAt      DateTime @default(now())
  updatedAt      DateTime @updatedAt

  pool ProviderPool @relation(fields: [poolId], references: [id])
}
```

### 6.5 ImageTaskAttempt

记录每次尝试，支撑故障转移与审计：

```prisma
model ImageTaskAttempt {
  id             String   @id @default(cuid())
  taskId          String
  tenantId        String
  endpointId      String
  status          String   // started, streaming, succeeded, failed, cancelled
  attemptNo       Int
  requestHash     String
  providerStatus  Int?
  errorCode       String?
  errorMessage    String?
  rawResponsePreview String?
  startedAt       DateTime @default(now())
  finishedAt      DateTime?
  latencyMs       Int?
  createdAt       DateTime @default(now())

  task     ImageTask        @relation(fields: [taskId], references: [id])
  endpoint ProviderEndpoint @relation(fields: [endpointId], references: [id])

  @@unique([taskId, attemptNo])
  @@index([tenantId, createdAt])
  @@index([endpointId, createdAt])
}
```

### 6.6 ProviderHealthMetric

```prisma
model ProviderHealthMetric {
  id              String   @id @default(cuid())
  endpointId      String
  windowStart     DateTime
  windowSeconds   Int
  successCount    Int      @default(0)
  failureCount    Int      @default(0)
  timeoutCount    Int      @default(0)
  rateLimitCount  Int      @default(0)
  avgLatencyMs    Int?
  p95LatencyMs    Int?
  createdAt       DateTime @default(now())

  @@index([endpointId, windowStart])
}
```

### 6.7 ImageAsset 本地存储字段

```prisma
model ImageAsset {
  id          String   @id @default(cuid())
  tenantId    String
  taskId      String?
  userId      String
  type        String   // input, mask, partial, output
  storageKey  String   // tenants/{tenantId}/tasks/{taskId}/outputs/{imageId}.png
  filePath    String?  // 服务器内部路径，不返回前端
  mime        String
  width       Int?
  height      Int?
  sizeBytes   Int?
  sha256      String?
  isDeleted   Boolean  @default(false)
  isBlocked   Boolean  @default(false)
  metadata    Json     @default("{}")
  createdAt   DateTime @default(now())

  @@index([tenantId, createdAt])
  @@index([taskId])
  @@index([sha256])
}
```

---

## 7. 管理后台细化

### 7.1 Provider Endpoint 管理页

页面：

```text
/admin/providers/endpoints
/admin/providers/endpoints/new
/admin/providers/endpoints/:endpointId
```

字段：

- 名称
- Base URL
- API Key
- API Key 尾号
- 状态：启用/禁用/维护
- 健康状态
- 超时秒数
- 最大并发
- 权重
- 优先级
- 支持 stream
- 支持 input image
- 支持 mask
- 最近成功时间
- 最近失败时间
- 熔断到期时间

操作：

- 新建 endpoint
- 编辑 endpoint
- 禁用 endpoint
- 进入维护模式
- 立即健康检查
- 重置熔断
- 查看最近 attempts

### 7.2 Provider Pool 管理页

页面：

```text
/admin/providers/pools
/admin/providers/pools/new
/admin/providers/pools/:poolId
```

字段：

- Pool 名称
- 调度策略
- 状态
- endpoint 列表
- endpoint 权重
- endpoint 优先级
- endpoint 最大并发

操作：

- 添加 endpoint 到 pool
- 从 pool 移除 endpoint
- 调整权重
- 调整优先级
- 测试 pool 可用性

### 7.3 Model 管理页

模型绑定 provider pool：

- 模型显示名
- 上游模型 ID
- Provider Pool
- 支持尺寸
- 支持格式
- 支持 stream
- 支持 mask
- 租户默认参数
- 最大输出图数量

### 7.4 任务监控页

页面：

```text
/admin/tasks
/admin/tasks/:taskId
```

显示：

- taskId
- tenant
- user
- model
- pool
- 当前 endpoint
- attempts 列表
- 状态
- 错误码
- 耗时
- partial 图片数量
- output 图片数量

操作：

- 取消任务
- 重试任务
- 指定 endpoint 重试
- 查看 rawResponsePreview
- 删除图片
- 封禁图片

### 7.5 Provider 健康监控页

页面：

```text
/admin/providers/health
```

指标：

- 成功率
- 错误率
- 超时率
- 429 比率
- p95 延迟
- 当前并发
- 熔断状态
- 最近失败原因

---

## 8. API 设计细化

### 8.1 Provider Endpoint CRUD

```text
GET    /api/v1/admin/provider-endpoints
POST   /api/v1/admin/provider-endpoints
GET    /api/v1/admin/provider-endpoints/:endpointId
PATCH  /api/v1/admin/provider-endpoints/:endpointId
DELETE /api/v1/admin/provider-endpoints/:endpointId
POST   /api/v1/admin/provider-endpoints/:endpointId/test
POST   /api/v1/admin/provider-endpoints/:endpointId/disable
POST   /api/v1/admin/provider-endpoints/:endpointId/enable
POST   /api/v1/admin/provider-endpoints/:endpointId/maintenance
POST   /api/v1/admin/provider-endpoints/:endpointId/reset-circuit
GET    /api/v1/admin/provider-endpoints/:endpointId/attempts
GET    /api/v1/admin/provider-endpoints/:endpointId/metrics
```

### 8.2 Provider Pool CRUD

```text
GET    /api/v1/admin/provider-pools
POST   /api/v1/admin/provider-pools
GET    /api/v1/admin/provider-pools/:poolId
PATCH  /api/v1/admin/provider-pools/:poolId
DELETE /api/v1/admin/provider-pools/:poolId
POST   /api/v1/admin/provider-pools/:poolId/endpoints
PATCH  /api/v1/admin/provider-pools/:poolId/endpoints/:endpointId
DELETE /api/v1/admin/provider-pools/:poolId/endpoints/:endpointId
POST   /api/v1/admin/provider-pools/:poolId/test
```

### 8.3 用户端任务 API

```text
POST   /api/v1/image-tasks
GET    /api/v1/image-tasks
GET    /api/v1/image-tasks/:taskId
GET    /api/v1/image-tasks/:taskId/events
POST   /api/v1/image-tasks/:taskId/cancel
POST   /api/v1/image-tasks/:taskId/retry
```

### 8.4 图片安全访问 API

不直接给静态直链。图片访问：

```text
GET  /api/v1/images/:imageId/preview
GET  /api/v1/images/:imageId/download
POST /api/v1/images/:imageId/download-token
GET  /api/v1/images/download/:token
```

规则：

- `preview`：后端鉴权后代理流式输出，适合 `<img src>`，但 URL 仍是平台 API。
- `download`：后端鉴权后设置下载响应头。
- `download-token`：生成一次性、短期 token。
- `download/:token`：后端验证 token、过期时间、使用次数，再代理流式输出。

禁止：

- 禁止 Nginx 直接暴露 storage root。
- 禁止返回服务器真实文件路径。
- 禁止返回永久公开 URL。

### 8.5 Health API

```text
GET  /api/v1/admin/provider-health
POST /api/v1/admin/provider-health/check-all
POST /api/v1/admin/provider-health/:endpointId/check
```

---

## 9. Provider Router 设计

### 9.1 文件结构

```text
apps/worker/src/provider-router/
├── providerRouter.ts
├── endpointSelector.ts
├── loadBalancers/
│   ├── weightedRoundRobin.ts
│   ├── weightedRandom.ts
│   ├── priorityFailover.ts
│   ├── leastLatency.ts
│   └── tenantSticky.ts
├── circuitBreaker.ts
├── retryPolicy.ts
├── healthEvaluator.ts
└── providerRouter.test.ts
```

### 9.2 Endpoint 选择输入

```ts
interface SelectEndpointInput {
  tenantId: string
  userId: string
  taskId: string
  modelId: string
  poolId: string
  capability: {
    stream: boolean
    inputImage: boolean
    mask: boolean
  }
  excludeEndpointIds?: string[]
}
```

### 9.3 Endpoint 选择输出

```ts
interface SelectedEndpoint {
  endpointId: string
  baseUrl: string
  encryptedApiKey: string
  model: string
  timeoutSeconds: number
  supportsStream: boolean
  supportsMask: boolean
  supportsInputImage: boolean
}
```

### 9.4 过滤规则

选择 endpoint 前先过滤：

- endpoint.status 必须 active。
- pool endpoint 必须 enabled。
- healthStatus 不能是 circuit_open，除非是 half_open 探测。
- currentConcurrency < maxConcurrency。
- capability 必须满足任务要求。
- 租户策略允许该 model/pool。

### 9.5 评分规则

```ts
score = baseWeight
  - errorRatePenalty
  - latencyPenalty
  - concurrencyPenalty
  - recentFailurePenalty
  + recentSuccessBonus
```

---

## 10. Retry / Failover 策略

### 10.1 RetryPolicy

```ts
interface RetryPolicy {
  maxAttempts: number
  perEndpointMaxAttempts: number
  retryableStatusCodes: number[]
  retryableErrorCodes: string[]
  backoff: {
    type: 'exponential'
    initialMs: number
    maxMs: number
    jitter: boolean
  }
  allowEndpointSwitch: boolean
}
```

默认：

```ts
const DEFAULT_RETRY_POLICY = {
  maxAttempts: 3,
  perEndpointMaxAttempts: 1,
  retryableStatusCodes: [408, 429, 500, 502, 503, 504],
  retryableErrorCodes: ['NETWORK_ERROR', 'TIMEOUT', 'STREAM_INTERRUPTED', 'EMPTY_RESPONSE'],
  backoff: { type: 'exponential', initialMs: 1000, maxMs: 10000, jitter: true },
  allowEndpointSwitch: true,
}
```

### 10.2 Attempt 流程

```text
attempt 1 -> endpoint A
  ├─ success -> task succeeded
  └─ retryable failure -> record failure -> update endpoint metrics -> maybe open circuit
        │
        ▼
attempt 2 -> endpoint B
  ├─ success -> task succeeded
  └─ retryable failure
        │
        ▼
attempt 3 -> endpoint C
  ├─ success -> task succeeded
  └─ failure -> task failed_retryable 或 waiting_provider
```

### 10.3 全部 endpoint 不可用

如果没有健康 endpoint：

- 如果任务还没超过最大等待时间：`status = waiting_provider`
- 延迟重新入队：`delay = 60s / 120s / 300s`
- 如果超过最大等待时间：`status = failed`
- 错误码：`NO_HEALTHY_PROVIDER_ENDPOINT`

### 10.4 业务不中断策略

用户侧表现：

- 创建任务仍成功。
- 任务显示“等待可用后端”。
- 后台显示 provider 故障。
- 恢复后自动继续执行 queued/waiting_provider 任务。

---

## 11. 健康检查设计

### 11.1 定时健康检查 Worker

新增独立 processor：

```text
apps/worker/src/processors/providerHealthProcessor.ts
```

周期：30 秒或 60 秒。

### 11.2 健康检查方式

分三级：

#### Level 1：网络连通性

请求：

```text
GET {baseUrl}/models
```

或配置的 health path。

#### Level 2：认证有效性

用 API Key 请求轻量接口，确认 401/403。

#### Level 3：Responses 能力探测

可选低频执行，不默认高频真实生成图片，避免成本。

### 11.3 健康状态判定

```text
healthy: 最近 N 次成功率 >= 95%，p95 延迟正常
 degraded: 最近 N 次成功率 70%-95% 或延迟偏高
unhealthy: 最近 N 次成功率 < 70%
circuit_open: 熔断器打开
unknown: 无足够样本
```

---

## 12. Worker 幂等和并发控制

### 12.1 任务锁

每个 task 执行前获取 Redis lock：

```text
lock:image-task:{taskId}
```

TTL：任务超时时间 + 60s。

### 12.2 Endpoint 并发令牌

执行 endpoint 前占用令牌：

```text
semaphore:provider-endpoint:{endpointId}
```

完成或失败后释放。

### 12.3 幂等结果写入

更新成功结果必须带条件：

```sql
WHERE id = taskId AND status IN ('running', 'streaming')
```

如果已 succeeded，不再覆盖。

---

## 13. 本地服务器安全文件存储细化

### 13.1 存储根目录

环境变量：

```env
LOCAL_STORAGE_ROOT=/var/lib/gpt-image-platform/files
LOCAL_STORAGE_PUBLIC_ACCESS=false
```

要求：

- 不放在 `public/`、`dist/`、Nginx static root 下。
- 只有 API/Worker 进程用户可读写。
- Nginx 不直接映射该目录。

### 13.2 文件路径

```text
/var/lib/gpt-image-platform/files/
  tenants/{tenantId}/
    tasks/{taskId}/
      inputs/{imageId}.png
      masks/{imageId}.png
      partials/{imageId}.png
      outputs/{imageId}.png
```

### 13.3 防路径穿越

StorageService 必须：

- 只接受内部生成的 `storageKey`。
- 禁止用户传入文件路径。
- `path.resolve(root, storageKey)` 后必须校验仍在 root 内。
- 文件扩展名由 MIME 推导，不信任上传文件名。

### 13.4 下载接口

后端流式输出：

```ts
reply.header('Content-Type', image.mime)
reply.header('Cache-Control', 'private, max-age=60')
reply.header('X-Content-Type-Options', 'nosniff')
return fs.createReadStream(filePath)
```

下载时：

```ts
reply.header('Content-Disposition', `attachment; filename="${safeFilename}"`)
```

### 13.5 一次性 token

```prisma
model DownloadToken {
  id        String   @id @default(cuid())
  tokenHash String   @unique
  imageId   String
  tenantId  String
  userId    String
  expiresAt DateTime
  usedAt    DateTime?
  createdAt DateTime @default(now())
}
```

规则：

- token 明文只返回一次。
- DB 只保存 hash。
- 默认有效期 60 秒。
- 使用后立即失效。

---

## 14. API 实例高可用

除了上游 Provider 多 API，平台自身 API 也要支持多实例：

```text
Nginx / LB
  ├─ api-1
  ├─ api-2
  └─ api-3
```

要求：

- API 实例无状态。
- Session 存 Redis 或 JWT。
- SSE 可用 Redis pub/sub 转发事件。
- 本地文件存储如果多 API/Worker 实例，必须使用共享挂载卷或固定由文件服务实例访问。

### 14.1 多实例本地文件存储注意

如果部署多台服务器：

- 方案 A：所有 API/Worker 挂载同一个共享文件系统。
- 方案 B：单独部署 file-service，只有 file-service 访问本地文件目录。
- 方案 C：按 tenant/task 分片到固定存储节点，并在 DB 记录 `storageNodeId`。

推荐 MVP：共享挂载卷。

---

## 15. 前端体验细化

### 15.1 用户端任务状态

```ts
type TaskStatus =
  | 'queued'
  | 'waiting_provider'
  | 'running'
  | 'streaming'
  | 'partial'
  | 'succeeded'
  | 'failed_retryable'
  | 'failed'
  | 'cancelled'
```

显示文案：

- queued：已排队
- waiting_provider：等待可用后端
- running：正在请求
- streaming：生成中
- partial：已有预览
- succeeded：完成
- failed_retryable：失败，可重试
- failed：失败
- cancelled：已取消

### 15.2 失败时用户提示

例如：

```text
当前图片服务繁忙，系统正在自动切换备用后端。
```

如果最终失败：

```text
所有可用后端均暂时不可用，请稍后重试。任务未消耗额度或额度已退回。
```

### 15.3 管理后台告警

Provider health 页面显示红色告警：

- endpoint 熔断
- endpoint 认证失败
- endpoint 错误率过高
- pool 无健康 endpoint
- waiting_provider 任务堆积

---

## 16. 任务拆分

### Phase A：Provider Pool 数据模型

#### Task A1: 添加 ProviderPool 和 Attempt schema

**Files:**

- Modify: `prisma/schema.prisma`

**Add models:**

- ProviderPool
- ProviderPoolEndpoint
- ImageTaskAttempt
- ProviderHealthMetric
- DownloadToken

**Verify:**

```bash
pnpm prisma validate
pnpm prisma migrate dev --name add_provider_pool_failover
```

### Phase B：Provider 管理 API

#### Task B1: ProviderEndpoint CRUD

**Files:**

- Create: `apps/api/src/modules/providers/providerEndpoint.routes.ts`
- Create: `apps/api/src/modules/providers/providerEndpoint.service.ts`
- Create: tests

#### Task B2: ProviderPool CRUD

**Files:**

- Create: `apps/api/src/modules/providers/providerPool.routes.ts`
- Create: `apps/api/src/modules/providers/providerPool.service.ts`
- Create: tests

#### Task B3: Health API

**Files:**

- Create: `apps/api/src/modules/providers/providerHealth.routes.ts`
- Create: `apps/api/src/modules/providers/providerHealth.service.ts`

### Phase C：Worker 路由与故障转移

#### Task C1: Endpoint selector

**Files:**

- Create: `apps/worker/src/provider-router/endpointSelector.ts`
- Create: `apps/worker/src/provider-router/loadBalancers/priorityFailover.ts`
- Create: tests

#### Task C2: Circuit breaker

**Files:**

- Create: `apps/worker/src/provider-router/circuitBreaker.ts`
- Create: tests

#### Task C3: Retry policy

**Files:**

- Create: `apps/worker/src/provider-router/retryPolicy.ts`
- Create: tests

#### Task C4: Image task attempts

**Files:**

- Modify: `apps/worker/src/processors/imageTaskProcessor.ts`
- Create: `apps/worker/src/services/taskAttempt.service.ts`

### Phase D：安全本地文件存储

#### Task D1: StorageService

**Files:**

- Create: `apps/api/src/modules/images/localStorage.service.ts`
- Create: `apps/worker/src/services/localStorage.service.ts`
- Create: tests

**Test:**

- path traversal 被拒绝。
- 正常 dataUrl 写入成功。
- 文件路径不返回前端。

#### Task D2: Image streaming endpoint

**Files:**

- Create: `apps/api/src/modules/images/image.routes.ts`
- Create: `apps/api/src/modules/images/downloadToken.service.ts`

### Phase E：管理后台页面

#### Task E1: Provider endpoint list/edit

**Files:**

- Create: `apps/admin/src/features/providers/EndpointListPage.tsx`
- Create: `apps/admin/src/features/providers/EndpointEditPage.tsx`

#### Task E2: Provider pool list/edit

**Files:**

- Create: `apps/admin/src/features/providers/PoolListPage.tsx`
- Create: `apps/admin/src/features/providers/PoolEditPage.tsx`

#### Task E3: Health dashboard

**Files:**

- Create: `apps/admin/src/features/providers/ProviderHealthPage.tsx`

#### Task E4: Task attempts view

**Files:**

- Modify: `apps/admin/src/features/tasks/AdminTaskDetailPage.tsx`

### Phase F：前端用户端适配

#### Task F1: waiting_provider 状态

**Files:**

- Modify: `apps/web/src/features/image-tasks/CloudTaskCard.tsx`
- Modify: `apps/web/src/features/image-tasks/TaskDetailPage.tsx`

#### Task F2: 安全图片访问

**Files:**

- Create: `apps/web/src/features/images/secureImageUrl.ts`

规则：图片 src 使用：

```text
/api/v1/images/{imageId}/preview
```

不使用永久直链。

---

## 17. 验收标准

### 17.1 Provider Pool

- [ ] 后台可创建多个 ProviderEndpoint。
- [ ] 后台可创建 ProviderPool。
- [ ] 一个 Pool 可绑定多个 Endpoint。
- [ ] 可设置 endpoint 权重、优先级、最大并发。
- [ ] 模型绑定 ProviderPool，而不是单 endpoint。

### 17.2 负载均衡

- [ ] weighted_round_robin 按权重分配。
- [ ] priority_failover 优先使用高优先级 endpoint。
- [ ] endpoint disabled 后不会被调度。
- [ ] endpoint maxConcurrency 满后不会继续分配。

### 17.3 故障转移

- [ ] endpoint A 超时后自动切 endpoint B。
- [ ] endpoint A 5xx 后自动切 endpoint B。
- [ ] endpoint A 429 后按策略退避并切换。
- [ ] 所有 endpoint 不可用时任务进入 waiting_provider。
- [ ] endpoint 恢复后 waiting_provider 任务可继续执行。

### 17.4 熔断

- [ ] 连续失败达到阈值后 endpoint 进入 circuit_open。
- [ ] circuit_open endpoint 不被正常任务调度。
- [ ] 到期后 half_open 探测成功可恢复。
- [ ] 管理后台可手动 reset circuit。

### 17.5 业务不中断

- [ ] 单个后端 API 故障时用户仍可创建任务。
- [ ] 单个后端 API 故障时任务可由备用 API 完成。
- [ ] 所有 API 故障时平台登录、历史、管理后台仍可用。
- [ ] 所有 API 故障时任务显示等待可用后端，不导致前端崩溃。

### 17.6 本地安全存储

- [ ] 图片保存到 `LOCAL_STORAGE_ROOT`。
- [ ] Nginx 不直接暴露文件目录。
- [ ] 数据库不保存公开永久 URL。
- [ ] 前端不接收服务器真实文件路径。
- [ ] 图片预览通过 `/api/v1/images/:imageId/preview` 鉴权代理。
- [ ] 下载 token 一次性、短期有效。
- [ ] path traversal 测试通过。

---

## 18. 部署建议

### 18.1 Docker Compose 服务

```yaml
services:
  postgres:
    image: postgres:16
  redis:
    image: redis:7
  api:
    build:
      context: .
      dockerfile: deploy/Dockerfile.api
    volumes:
      - image-files:/var/lib/gpt-image-platform/files
  worker:
    build:
      context: .
      dockerfile: deploy/Dockerfile.worker
    volumes:
      - image-files:/var/lib/gpt-image-platform/files
  web:
    build:
      context: .
      dockerfile: deploy/Dockerfile.web
  admin:
    build:
      context: .
      dockerfile: deploy/Dockerfile.admin
  nginx:
    image: nginx:alpine

volumes:
  image-files:
```

### 18.2 生产环境变量

```env
DATABASE_URL=postgresql://...
REDIS_URL=redis://...
LOCAL_STORAGE_ROOT=/var/lib/gpt-image-platform/files
LOCAL_STORAGE_PUBLIC_ACCESS=false
APP_ENCRYPTION_KEY=...
JWT_SECRET=...
COOKIE_SECRET=...
PROVIDER_HEALTH_CHECK_INTERVAL_SECONDS=60
PROVIDER_CIRCUIT_FAILURE_THRESHOLD=3
PROVIDER_CIRCUIT_OPEN_SECONDS=60
IMAGE_TASK_MAX_ATTEMPTS=3
IMAGE_TASK_WAITING_PROVIDER_MAX_MINUTES=30
```

---

## 19. 推荐实现顺序

1. 数据库新增 ProviderPool / Attempt / HealthMetric。
2. 管理后台 ProviderEndpoint CRUD。
3. ProviderPool CRUD。
4. Worker Endpoint Selector。
5. RetryPolicy + CircuitBreaker。
6. ImageTaskAttempt 记录。
7. Health Check Worker。
8. waiting_provider 状态。
9. 本地安全存储。
10. 管理后台健康监控。
11. 用户端状态体验优化。

---

## 20. 总结

本细化方案保证：

- 用户端不接触第三方 API Key。
- 用户端不依赖本地 IndexedDB 作为主历史。
- fal.ai 被移除。
- 图片文件不走对象存储，不给永久直链。
- 图片存储在本地服务器受控目录中。
- 所有图片访问都经过后端鉴权。
- 后台可配置多个 OpenAI 兼容后端 API。
- 支持权重负载均衡、优先级故障转移、健康检查、熔断、重试。
- 单个后端 API 故障不会影响平台登录、管理、任务创建和已有历史查看。
- 多后端 API 中只要有一个健康，任务就可以继续完成。
