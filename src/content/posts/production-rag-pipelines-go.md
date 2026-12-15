---
title: "用 Go 构建生产级 RAG 流水线：文档分块、向量嵌入与大规模检索"
published: 2026-11-27
description: "从一个只用了三天的知识库原型出发，用 Go 和 pgvector 实现文档入库、向量检索与重排，再用评测集检验每一次改动。"
tags: [RAG, Go, PostgreSQL, 大模型]
category: AI
lang: zh-CN
---


想象一下，团队用三天搭出了一个内部文档问答系统。演示时，它答得出奇地准，管理层当场同意上线。技术栈也很常见：LangChain、OpenAI 的嵌入模型、托管向量数据库，再按每 1,000 个 token 把文档切成等长的块。

六周后，团队悄悄下线了它。真实用户提问时，能检索到相关内容的次数还不到一半。复盘时往往会发现好几处问题：段落被从中间切断，答案丢了上下文；重新入库时用了不同维度的向量；检索质量已经下降数周，却一直没有评测能发现它。向量库跑在单节点上，HNSW 索引从头到尾都用默认参数，没人测过它能否同时满足召回率和延迟要求。

把检索增强生成（RAG）用到生产环境，要解决的是这些具体问题。分块要保留文意，嵌入需要版本管理，索引参数要用真实查询调优，质量退化要在用户发现之前就能测出来。

## 从原型到生产，要改哪些地方？

| 决策 | 原型里的做法 | 上线时要考虑什么 |
| --- | --- | --- |
| 分块 | 每 1,000 个 token 硬切，无重叠 | 按段落和章节切分，以 512 个 token 为目标。从 10%～20% 的重叠比例起步，用评测集调参 |
| 嵌入模型 | 直接调用 `text-embedding-3-small` | 将模型与维度一起记录为 `text-embedding-3-small@1536`，避免新旧向量混用 |
| 向量存储 | 托管数据库，沿用默认配置 | 使用 PostgreSQL 与 pgvector，按延迟、召回率和成本调整 HNSW 索引 |
| 检索 | 按余弦相似度取前 10 条 | 可先取前 20 条，用 MMR 重排以减少重复，并为依赖精确词匹配的查询准备关键词检索 |
| 评测 | 手动试几个问题 | 维护标注好的基准测试集，让每个 PR 都能看到检索指标 |
| 监控 | 查看日志 | 跟踪延迟、费用、缓存命中率和基准集得分，及早发现退化 |

## 架构总览

**离线入库**　文档 → 按结构分块 → 调用嵌入 API → 向量与元数据一同写入 pgvector  
**在线问答**　用户提问 → 查询向量 → 余弦相似度检索 → MMR 重排 → 将上下文交给大模型生成回答

这两条路径涉及五个环节，每一处的失误都可能影响下一步。

1. **入库。** 首次全量处理，之后增量更新。切块和计算向量放在离线完成，同时记录来源、章节标题和嵌入版本。重复处理同一份文档必须幂等。更新时应在同一个事务中替换该文档的全部旧块，让查询始终读到完整的某一版。
2. **向量化。** 把各块文本发给 OpenAI 的嵌入 API。近期算过的向量可以缓存在进程内，以降低延迟和费用。模型或输出维度一旦改变，就要为全部块重算向量。
3. **检索。** 用入库时的同一模型和版本编码问题，再从索引取最相似的 K 个块。通常先取 10～20 个候选，用最大边际相关性（MMR）减少重复，让模型从中选出最相关的 3～5 个作为上下文。
4. **降级。** 向量检索没有结果时，可以在块文本上做关键词搜索。数据库连接失败或超时时，则返回预先缓存的热门查询结果，让用户仍能获得部分服务。
5. **评测。** 在 CI 中为每次流水线变更运行一组人工挑选的“问题—预期命中文本块 ID”样例。记录命中率、精确率、召回率和延迟，以便在上线前发现回归。

```go title="domain.go"
// domain.go — core types flowing through the pipeline
package rag

import (
	"time"
	"github.com/google/uuid"
)

type Document struct {
	ID        uuid.UUID
	Title     string
	Content   string
	Source    string
	Metadata  map[string]string
	UpdatedAt time.Time
}

type Chunk struct {
	ID               uuid.UUID
	DocumentID       uuid.UUID
	Content          string
	Index            int
	Metadata         map[string]string
	Embedding        []float32
	EmbeddingVersion string  // Critical: track model version
	TokenCount       int
}

type SearchRequest struct {
	Query          string
	TopK           int
	MinScore       float64
	MetadataFilter map[string]string
	UseMRR         bool
	MRRLambda      float64  // 0 = max diversity, 1 = max relevance
}

type SearchResult struct {
	Chunk     Chunk
	Score     float64
	RankScore float64
}
```

## 怎样切块，才能保住上下文？

切块决定了后续检索能看到什么。一个块如果连一个完整意思都没有表达清楚，换更好的嵌入模型或排序算法也很难补救。

**等长分块**实现简单，但第 512 个 token 可能正好在句子或段落中间。代码、日志或表格的边界本身就有意义，切走一半后，向量所能表达的信息也残缺了。

**按语义边界分块**先识别段落、章节等结构，再把完整单元合并成接近目标长度的块。可以从 512 个 token 和 10%～20% 的相邻块重叠起步，具体取值由自己的基准集决定。目标是尽量保全段落、列表项和代码块。

```go title="chunker.go"
// chunker.go — semantic chunking
package rag

import (
	"fmt"
	"strings"
	"github.com/google/uuid"
	"github.com/pkoukk/tiktoken-go"
)

type SemanticChunker struct {
	targetSize int // tokens (e.g., 512)
	overlap    int // tokens (e.g., 50 for 10% overlap)
	enc        *tiktoken.Tiktoken
}

func NewSemanticChunker(targetSize, overlap int) (*SemanticChunker, error) {
	enc, err := tiktoken.EncodingForModel("text-embedding-3-small")
	if err != nil {
		return nil, fmt.Errorf("init tokenizer: %w", err)
	}
	return &SemanticChunker{
		targetSize: targetSize,
		overlap:    overlap,
		enc:        enc,
	}, nil
}

// Chunk splits on paragraph boundaries, then merges into target-sized chunks.
func (c *SemanticChunker) Chunk(doc Document) []Chunk {
	// Split by double newline (paragraph boundary)
	paras := strings.Split(doc.Content, "\n\n")

	var chunks []Chunk
	var buffer strings.Builder
	bufferTokens := 0

	for _, para := range paras {
		para = strings.TrimSpace(para)
		if para == "" {
			continue
		}

		paraTokens := len(c.enc.Encode(para, nil, nil))

		// If adding this paragraph exceeds target size, flush buffer.
		if bufferTokens+paraTokens > c.targetSize && buffer.Len() > 0 {
			chunks = append(chunks, Chunk{
				ID:         uuid.New(),
				DocumentID: doc.ID,
				Content:    buffer.String(),
				Index:      len(chunks),
				Metadata:   copyMetadata(doc.Metadata),
				TokenCount: bufferTokens,
			})
			buffer.Reset()
			bufferTokens = 0
		}

		// Add paragraph to buffer
		if buffer.Len() > 0 {
			buffer.WriteString("\n\n")
		}
		buffer.WriteString(para)
		bufferTokens += paraTokens + 2 // +2 for separator
	}

	// Flush final buffer
	if buffer.Len() > 0 {
		chunks = append(chunks, Chunk{
			ID:         uuid.New(),
			DocumentID: doc.ID,
			Content:    buffer.String(),
			Index:      len(chunks),
			Metadata:   copyMetadata(doc.Metadata),
			TokenCount: bufferTokens,
		})
	}

	return chunks
}

func copyMetadata(src map[string]string) map[string]string {
	dst := make(map[string]string, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}
```

内部文档、博客、技术规范和知识库有明确结构，保留章节与列表往往能提高命中率。对于内容较为同质的工单、原始文本或格式一致的日志，等长分块配合 50～100 个 token 的重叠也可能足够。实践中可以先测等长切分的命中率，低于产品要求时，再判断错误是否集中在边界处。结构越丰富，利用结构所获得的收益通常越大。

*译注：上例实现了按空行拆段和合并。虽然构造函数接收 overlap，分块循环没有实际使用它，超长单段也可能超过目标长度。*

## 嵌入模型的选择与版本管理

按原文写作时的价格，OpenAI 的低成本模型 `text-embedding-3-small` 每百万 token 约 0.02 美元。按每页 800 个 token 估算，1 美元可处理约 62,500 页。模型默认输出 1,536 维向量，也支持通过 `dimensions` 缩短到 512 或 768 维。背后的技术是套娃式表征学习（Matryoshka representation learning）。当存储和索引构建占主要成本时，可以评估降低维度带来的精度损失。

选定维度后，把**模型名称与维度一起写入每个块的元数据**。更换模型或维度时要重新计算所有块。即使两个模型输出维度相同，它们的向量也未必处在同一语义空间，直接计算余弦相似度会得到没有可比性的分数。

```go title="embedder.go"
// embedder.go — embedding with versioning and caching
package rag

import (
	"context"
	"fmt"
	"os"
	"sync"

	"github.com/sashabaranov/go-openai"
)

const EmbeddingVersion = "text-embedding-3-small@1536"

type EmbeddingService struct {
	client   *openai.Client
	version  string
	cache    map[string][]float32
	cacheMu  sync.RWMutex
	hitRate  float64
}

func NewEmbeddingService() *EmbeddingService {
	return &EmbeddingService{
		client:  openai.NewClient(os.Getenv("OPENAI_API_KEY")),
		version: EmbeddingVersion,
		cache:   make(map[string][]float32),
	}
}

// Embed calls OpenAI with in-memory caching and version tracking.
// Returns embeddings aligned to the input order of texts, so callers can
// assign results by index. Cache hits and freshly fetched vectors are both
// written back to their original position — never appended in arrival order.
func (es *EmbeddingService) Embed(ctx context.Context, texts []string) ([][]float32, error) {
	embeddings := make([][]float32, len(texts))
	var toEmbed []string
	var toEmbedIdx []int // original index in texts for each uncached entry
	hitCount := 0

	// Check cache, recording the input position of every miss.
	es.cacheMu.RLock()
	for i, text := range texts {
		if emb, ok := es.cache[text]; ok {
			embeddings[i] = emb
			hitCount++
		} else {
			toEmbed = append(toEmbed, text)
			toEmbedIdx = append(toEmbedIdx, i)
		}
	}
	es.cacheMu.RUnlock()

	// Call API for uncached texts (batch up to 2048 per OpenAI limits)
	if len(toEmbed) > 0 {
		resp, err := es.client.CreateEmbeddings(ctx, openai.EmbeddingRequest{
			Input: toEmbed,
			Model: openai.SmallEmbedding3,
		})
		if err != nil {
			return nil, fmt.Errorf("embedding API: %w", err)
		}
		if len(resp.Data) != len(toEmbed) {
			return nil, fmt.Errorf("embedding API returned %d vectors for %d inputs", len(resp.Data), len(toEmbed))
		}

		// Cache each vector and place it at its ORIGINAL input index.
		// OpenAI does not guarantee resp.Data is returned in request order — each
		// item carries an Index into the request Input — so key by data.Index.
		es.cacheMu.Lock()
		for _, data := range resp.Data {
			embedding := make([]float32, len(data.Embedding))
			for j, v := range data.Embedding {
				embedding[j] = float32(v)
			}
			es.cache[toEmbed[data.Index]] = embedding
			embeddings[toEmbedIdx[data.Index]] = embedding
		}
		es.cacheMu.Unlock()
	}

	// Track cache hit rate for monitoring
	if len(texts) > 0 {
		es.hitRate = float64(hitCount) / float64(len(texts))
	}

	return embeddings, nil
}

// Version returns the embedding model version (stored in chunk metadata).
func (es *EmbeddingService) Version() string {
	return es.version
}
```

不变的文档反复入库、用户多次提出同一个问题，都会产生可复用的向量。示例使用进程内缓存；多实例部署可以用 Redis 或 Memcached 共享缓存。假设有 100 万个块，每块约 512 个 token，每月入库两次，缓存命中率为 40%，按上述单价每月约省 8 美元。单项支出不大，多个服务累计起来就有意义。

## 用 PostgreSQL 和 pgvector 存储向量

pgvector 可以与业务数据共用 PostgreSQL 实例，运维开销较低，而且能够在 SQL 中组合向量检索和关键词检索。与 IVFFlat 相比，HNSW 通常能在查询速度和召回率之间取得更好的平衡，代价是建索引更慢、内存用量更大。延迟要用自己的语料和实例规格测量。

下面的表结构同时支持溯源与查询。向量索引服务于相似度搜索，元数据索引用于过滤，文档 ID 索引则用于重新入库时定位旧块。

```sql title="表结构与索引"
-- chunks table with pgvector
CREATE TABLE chunks (
    id uuid PRIMARY KEY,
    document_id uuid NOT NULL,
    content text NOT NULL,
    chunk_index int NOT NULL,
    embedding vector(1536),  -- OpenAI text-embedding-3-small
    embedding_version varchar(50) NOT NULL,  -- e.g., "text-embedding-3-small@1536"
    token_count int,
    metadata jsonb,  -- {source, category, author, chunk_section}
    created_at timestamp DEFAULT now(),
    updated_at timestamp DEFAULT now()
);

-- HNSW index for vector search (m=16 is the default; ef_construction defaults to 64)
-- Higher ef_construction buys recall at the cost of build time and insert speed
CREATE INDEX idx_chunks_embedding ON chunks USING hnsw (embedding vector_cosine_ops)
WITH (m = 16, ef_construction = 200);

-- Metadata index for filtering
CREATE INDEX idx_chunks_metadata ON chunks USING gin(metadata);

-- Partial index for current embedding version (ignore deprecated)
CREATE INDEX idx_chunks_current_version ON chunks (embedding_version)
WHERE embedding_version = 'text-embedding-3-small@1536';

-- DocumentID index for deletion (idempotent re-ingestion)
CREATE INDEX idx_chunks_document_id ON chunks(document_id);
```

下面是检索层实现。它负责查询和元数据过滤。返回空集合时由调用方决定是否走关键词回退，这和数据库连接失败是两种不同情况。

```go title="retriever.go"
// retriever.go
package rag

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"log/slog"

	pgvector "github.com/pgvector/pgvector-go"
)

type ChunkRepository struct {
	db     *sql.DB
	logger *slog.Logger
}

// Search retrieves top-k chunks by cosine similarity, with optional metadata filtering.
// An empty result is not an error; the caller owns any keyword fallback.
func (r *ChunkRepository) Search(
	ctx context.Context,
	queryEmbedding []float32,
	topK int,
	minScore float64,
	filters map[string]string,
) ([]SearchResult, error) {
	vec := pgvector.NewVector(queryEmbedding)

	// Vector similarity search (cosine <=> in pgvector)
	query := `
		SELECT id, document_id, content, metadata, token_count, embedding,
		       1 - (embedding <=> $1::vector) as similarity
		FROM chunks
		WHERE embedding_version = $2
		AND 1 - (embedding <=> $1::vector) >= $3
	`
	args := []interface{}{vec, "text-embedding-3-small@1536", minScore}

	// Add metadata filters (exact match). Keys are bind parameters too —
	// interpolating them into the SQL string would be an injection vector.
	filterIdx := 4
	for key, val := range filters {
		query += fmt.Sprintf(" AND metadata->>$%d::text = $%d", filterIdx, filterIdx+1)
		args = append(args, key, val)
		filterIdx += 2
	}

	query += fmt.Sprintf(" ORDER BY embedding <=> $1 LIMIT $%d", filterIdx)
	args = append(args, topK)

	rows, err := r.db.QueryContext(ctx, query, args...)
	if err != nil {
		r.logger.Error("vector search failed", "error", err)
		return nil, fmt.Errorf("query error: %w", err)
	}
	defer rows.Close()

	var results []SearchResult
	for rows.Next() {
		var sr SearchResult
		var tokCount int
		var metaJSON []byte // database/sql cannot scan jsonb into a map directly
		var emb pgvector.Vector
		if err := rows.Scan(&sr.Chunk.ID, &sr.Chunk.DocumentID, &sr.Chunk.Content,
			&metaJSON, &tokCount, &emb, &sr.Score); err != nil {
			return nil, fmt.Errorf("scan chunk: %w", err)
		}
		if len(metaJSON) > 0 {
			if err := json.Unmarshal(metaJSON, &sr.Chunk.Metadata); err != nil {
				return nil, fmt.Errorf("decode chunk metadata: %w", err)
			}
		}
		sr.Chunk.TokenCount = tokCount
		// Load the stored vector too: ComputeMMR needs chunk-to-chunk cosine
		// similarity. Without this, sr.Chunk.Embedding stays nil and the MMR
		// diversity term is always 0 — reranking degrades to plain relevance.
		sr.Chunk.Embedding = emb.Slice()
		results = append(results, sr)
	}

	return results, rows.Err()
}
```

## 三种生产环境中的常用做法

### 限制嵌入缓存容量

原文将这一模式称为 LRU 缓存。下面的简化示例会在容量超限时淘汰最早写入的一批条目。由于缓存命中时不调整顺序，实际淘汰顺序按写入先后排列。

```go title="嵌入缓存"
type EmbeddingCache struct {
	mu       sync.RWMutex
	cache    map[string][]float32
	lru      []string
	maxSize  int
}

func (ec *EmbeddingCache) GetOrCompute(text string, fn func() ([]float32, error)) ([]float32, error) {
	ec.mu.RLock()
	if emb, ok := ec.cache[text]; ok {
		ec.mu.RUnlock()
		return emb, nil
	}
	ec.mu.RUnlock()

	emb, err := fn()
	if err != nil {
		return nil, err
	}

	ec.mu.Lock()
	ec.cache[text] = emb
	ec.lru = append(ec.lru, text)

	// Evict oldest 20% when cache exceeds maxSize
	if len(ec.cache) > ec.maxSize {
		evict := ec.maxSize / 5
		for i := 0; i < evict && len(ec.lru) > 0; i++ {
			old := ec.lru[0]
			ec.lru = ec.lru[1:]
			delete(ec.cache, old)
		}
	}
	ec.mu.Unlock()

	return emb, nil
}
```

以每百万 token 0.02 美元估算，100 万个块、每块 512 个 token、每月处理两次，合计约 10 亿个 token。不启用缓存时每月约 20 美元；命中率达到 40%～50% 时，可省约 8～10 美元。若规模扩大到 1,000 万个块，节省额约为每月 80～100 美元。

### 为数据库故障准备回退结果

向量库不可用时，可以返回提前算好的热门结果。示例在识别出连接拒绝、超时或连接重置后读取缓存，同时把其他错误交给调用方处理。

```go title="数据库故障回退"
func (r *ChunkRepository) SearchWithFallback(
	ctx context.Context,
	queryEmbedding []float32,
	topK int,
) ([]SearchResult, error) {
	results, err := r.Search(ctx, queryEmbedding, topK, 0.5, nil)
	if err != nil && isConnectionError(err) {
		// Vector DB is down; return cached top-100 popular chunks
		r.logger.Warn("vector DB unavailable, using fallback cache")
		return r.cachedPopularResults(), nil
	}
	if err != nil {
		return nil, err
	}
	return results, nil
}

func isConnectionError(err error) bool {
	s := err.Error()
	return strings.Contains(s, "connection refused") ||
		strings.Contains(s, "i/o timeout") ||
		strings.Contains(s, "connection reset")
}
```

原文还给出一种面向用户的降级方式：如果后端已接受请求并会继续处理，可以返回 HTTP 202 和空结果集，在界面上显示“搜索结果加载中”。上面的 Go 代码演示的是热门结果缓存，HTTP 状态由接口层决定。

### 用 MMR 重排，减少重复上下文

如果同一篇文章的相邻段落都与问题高度相似，前十个结果可能全部出自这一篇。MMR 每选择一个块，都会重新考虑剩余候选与**问题**的相关性，以及它们和**已选块**的相似性。

```go title="mmr.go"
// mmr.go
import "math"

func ComputeMMR(results []SearchResult, lambda float64, topK int) []SearchResult {
	selected := []SearchResult{}
	remaining := results

	for len(selected) < topK && len(remaining) > 0 {
		bestIdx := 0
		bestScore := lambda*remaining[0].Score - (1-lambda)*maxSimilarityToSelected(remaining[0], selected)

		for i := 1; i < len(remaining); i++ {
			score := lambda*remaining[i].Score - (1-lambda)*maxSimilarityToSelected(remaining[i], selected)
			if score > bestScore {
				bestScore = score
				bestIdx = i
			}
		}

		selected = append(selected, remaining[bestIdx])
		remaining = append(remaining[:bestIdx], remaining[bestIdx+1:]...)
	}

	return selected
}

func cosineSimilarity(a, b []float32) float64 {
	var dot float64
	var normA, normB float64
	for i := range a {
		dot += float64(a[i]) * float64(b[i])
		normA += float64(a[i]) * float64(a[i])
		normB += float64(b[i]) * float64(b[i])
	}
	if normA == 0 || normB == 0 {
		return 0
	}
	return dot / (math.Sqrt(normA) * math.Sqrt(normB))
}

func maxSimilarityToSelected(r SearchResult, selected []SearchResult) float64 {
	maxSim := 0.0
	for _, s := range selected {
		sim := cosineSimilarity(r.Chunk.Embedding, s.Chunk.Embedding)
		if sim > maxSim {
			maxSim = sim
		}
	}
	return maxSim
}
```

例如将 `lambda` 设为 0.6，查询相关性的权重就是 60%，与已选内容重复的惩罚项权重为 40%。多个候选来自同一章节或相邻段落时，这种重排尤其有用。

## 用基准集评测检索质量

人工选取代表性问题，并为每道题标出预期应检索到的块 ID。分块策略、模型或索引参数改变时，都运行同一套评测。这样可以在收到用户投诉之前发现退化。

| 指标 | 它回答的问题 |
| --- | --- |
| 命中率 | 有多少查询至少找回了一个预期块？ |
| 精确率 | 返回的块中，有多少与问题相关？ |
| 召回率 | 所有应找回的块中，实际找回了多少？ |
| P99 延迟 | 99% 的查询能在多长时间内完成？ |

```go title="eval_test.go"
// eval_test.go
package rag

import (
	"context"
	"testing"
	"time"
)

type EvalCase struct {
	Query            string
	ExpectedChunkIDs []string
	Category         string
}

func TestRetrievalQuality(t *testing.T) {
	goldenSet := loadGoldenTestSet("testdata/golden_evals.json")

	var hitRates, precisions, recalls []float64
	var latencies []time.Duration

	for _, tc := range goldenSet {
		emb, err := embedder.Embed(context.Background(), []string{tc.Query})
		if err != nil {
			t.Fatalf("embed: %v", err)
		}

		start := time.Now()
		results, err := repo.Search(context.Background(), emb[0], 10, 0.5, nil)
		latencies = append(latencies, time.Since(start))
		if err != nil {
			t.Fatalf("search: %v", err)
		}

		// Compute metrics
		retrieved := extractIDs(results)
		hit := contains(retrieved, tc.ExpectedChunkIDs[0])
		hitRates = append(hitRates, boolToFloat(hit))

		prec := precision(retrieved, tc.ExpectedChunkIDs)
		recall := recall(retrieved, tc.ExpectedChunkIDs)
		precisions = append(precisions, prec)
		recalls = append(recalls, recall)
	}

	// Assert thresholds (fail if regression detected)
	avgHit := avg(hitRates)
	if avgHit < 0.75 {
		t.Errorf("hit rate %.3f below threshold 0.75", avgHit)
	}

	avgPrec := avg(precisions)
	if avgPrec < 0.65 {
		t.Errorf("precision %.3f below threshold 0.65", avgPrec)
	}

	p99Latency := percentile(latencies, 99)
	if p99Latency > 500*time.Millisecond {
		t.Errorf("p99 latency %v exceeds 500ms threshold", p99Latency)
	}

	t.Logf("Hit Rate: %.3f | Precision: %.3f | Recall: %.3f | p99 Latency: %v",
		avgHit, avgPrec, avg(recalls), p99Latency)
}
```

## 入库流水线与批处理

入库把文档分块、并行计算嵌入和数据库写入串在一起。文档更新要求幂等：先成功算出新版的向量，再原子替换旧块。即使嵌入请求失败，用户仍能检索旧版文档。

```go title="ingest.go"
// ingest.go
package rag

import (
	"context"
	"fmt"
	"log/slog"
	"time"
)

type Ingester struct {
	chunker  *SemanticChunker
	embedder *EmbeddingService
	repo     *ChunkRepository
	logger   *slog.Logger
}

func NewIngester(
	chunker *SemanticChunker,
	embedder *EmbeddingService,
	repo *ChunkRepository,
	logger *slog.Logger,
) *Ingester {
	return &Ingester{
		chunker:  chunker,
		embedder: embedder,
		repo:     repo,
		logger:   logger,
	}
}

// Ingest processes a document: chunk → embed → store (idempotent).
// Old chunks are replaced only after embedding succeeds, so a failed run
// leaves the previous version of the document fully searchable.
func (ing *Ingester) Ingest(ctx context.Context, doc Document) error {
	start := time.Now()

	// Step 1: Chunk the document
	chunks := ing.chunker.Chunk(doc)
	if len(chunks) == 0 {
		ing.logger.Warn("document produced no chunks",
			"document_id", doc.ID,
			"title", doc.Title)
	}

	// Step 2: Embed chunks in batches (OpenAI limit: 2048 per request)
	const embedBatchSize = 256
	for i := 0; i < len(chunks); i += embedBatchSize {
		end := i + embedBatchSize
		if end > len(chunks) {
			end = len(chunks)
		}

		texts := make([]string, end-i)
		for j := i; j < end; j++ {
			texts[j-i] = chunks[j].Content
		}

		embeddings, err := ing.embedder.Embed(ctx, texts)
		if err != nil {
			return fmt.Errorf("embed batch %d-%d: %w", i, end, err)
		}

		for j, emb := range embeddings {
			chunks[i+j].Embedding = emb
			chunks[i+j].EmbeddingVersion = ing.embedder.Version()
		}
	}

	// Step 3: Delete old chunks and insert new ones in one transaction
	// (an empty document just loses its old chunks).
	if err := ing.repo.ReplaceDocumentChunks(ctx, doc.ID, chunks); err != nil {
		return fmt.Errorf("replace chunks: %w", err)
	}

	ing.logger.Info("document ingested",
		"document_id", doc.ID,
		"title", doc.Title,
		"chunks", len(chunks),
		"duration", time.Since(start),
	)

	return nil
}

// IngestBatch processes multiple documents concurrently with bounded parallelism.
func (ing *Ingester) IngestBatch(
	ctx context.Context, docs []Document, concurrency int,
) error {
	sem := make(chan struct{}, concurrency)
	errCh := make(chan error, len(docs))

	for _, doc := range docs {
		sem <- struct{}{}
		go func(d Document) {
			defer func() { <-sem }()
			if err := ing.Ingest(ctx, d); err != nil {
				errCh <- fmt.Errorf("ingest %s: %w", d.ID, err)
			}
		}(doc)
	}

	// Wait for all goroutines to finish
	for i := 0; i < cap(sem); i++ {
		sem <- struct{}{}
	}
	close(errCh)

	var errs []error
	for err := range errCh {
		errs = append(errs, err)
	}

	if len(errs) > 0 {
		return fmt.Errorf("%d documents failed ingestion: %w", len(errs), errs[0])
	}
	return nil
}
```

原文建议每次请求合并 256 个块，并指出当时 OpenAI 接口每次最多支持 2,048 个输入。处理 10 万个块时，每块单发需要 10 万次请求，每批 256 个只需 **391 次**。参与计算的 token 总数基本相同，按 token 计费的嵌入成本也基本相同。批处理省下的是网络往返和每次请求的固定开销，也降低了触发请求频率限制的可能。

## 部署前检查

| 检查项 | 验证方式 |
| --- | --- |
| 嵌入版本 | 每块记录模型与维度，例如 `text-embedding-3-small@1536`，查询与入库使用相同版本 |
| 全量重建 | 验证能在 24 小时内重新计算全部块的嵌入，为升级模型预留能力 |
| 基准集 | 收集人工标注的问题及预期块，作为质量评测依据 |
| CI 评测 | 每个 PR 运行检索测试。命中率下降超过预设阈值（例如 5%）时阻止合并 |
| 故障降级 | 模拟向量库宕机，检查接口是否能返回缓存的前十条热门结果 |
| 索引调优 | 对百万块规模，可从 `m=16`、`ef_construction=200` 开始测试，再根据延迟和召回率调整 |
| 配额与限流 | 对嵌入调用分批并监控配额，避免单个租户用尽共享额度 |
| 成本 | 按查询与入库批次记录 token 数，同时关注嵌入和生成的累计费用 |

## 从简单实现开始，按测量结果迭代

一开始就把所有优化都加进去，是 RAG 项目常见的弯路。第一版可以从 512 个 token 的等长块、`text-embedding-3-small`、pgvector 默认 HNSW 参数和前十条相似度检索起步。**第一天就建立评测流水线**，先测出命中率、精确率和召回率。

如果失败集中在跨块边界的问题上，再试语义分块；如果召回率偏低，测试提高 HNSW 的 `m`；如果带有明确关键词的查询表现较差，再加入混合检索。每项优化都应在同一套基准集上体现出可测量的收益。评测、运行指标和故障降级，让一个演示用的原型具备长期运行的条件。

## 常见问题

### 为什么演示效果很好，上线后却经常找错资料？

等长切分可能切断段落，模型或维度变更可能导致向量混用，默认索引参数也可能无法满足实际负载下的延迟和召回要求。缺少持续评测时，这些问题会一直积累到用户发现。

### 应该选哪种分块策略？

对结构化文档，优先考虑保留段落、标题和列表等单元，并为各块保存来源、章节标题等可过滤的元数据。可以从 10%～20% 的重叠开始实验，再用基准集确定合适的取值。

### 如何判断检索质量有没有改善？

选取真实问题，标注能支持正确答案的文本块。精确率衡量取回的内容有多少相关，召回率衡量相关材料有多少被找到。分块、嵌入模型和索引参数每次变更后都重跑评测，才能把结果与上一版比较。

### 为什么用 Go 编排 RAG？

入库、嵌入 API 调用、数据库查询和 HTTP 服务的大部分时间都在等待 I/O。Go 的并发模型、静态类型和单二进制部署有助于简化运行维护。大模型与嵌入模型通过远程 API 执行，编排服务不依赖本地机器学习库，因此也可以用 Go 实现。
