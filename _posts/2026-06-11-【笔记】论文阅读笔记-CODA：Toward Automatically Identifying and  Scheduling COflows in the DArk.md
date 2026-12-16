---
title: 【笔记】[SIGCOMM'16] CODA：Toward Automatically Identifying and  Scheduling COflows in the DArk
categories:
  - Papers
tags:
  - coflow
comments: true
excerpt: "SIGCOMM 2016 论文阅读笔记-CODA：Toward Automatically Identifying and Scheduling COflows in the DArk"

---

**CODA：Toward Automatically Identifying and  Scheduling COflows in the DArk**
>Hong Zhang (1SING Group, Hong Kong University of Science and Technology), Li Chen (1SING Group, Hong Kong University of Science and Technology), Bairen Yi (1SING Group, Hong Kong University of Science and Technology), Kai Chen (1SING Group, Hong Kong University of Science and Technology), Mosharaf Chowdhury (University of Michigan), Yanhui Geng (Huawei) 

## 背景/动机

在 CODA 之前，所有 coflow-based 方案（如 Varys、Aalo）都需要应用程序显式调用 coflow API 来标注哪些 flow 属于同一个 coflow。作者尝试改造 Hadoop 2.7 和 Spark 1.6 接入 Aalo 的 API，发现存在三大障碍：需要侵入式重构（涉及 RPC/messaging 层多层抽象）、阻塞与非阻塞 I/O 接口不匹配（要靠 Java bytecode instrumentation 才能 hook）、以及第三方通信库（如 Akka、Netty）的介入。这促使他们设计一个完全在网络层面观察、不动应用代码的识别方案——也就是"in the dark"的含义：仅凭外部可观测的流属性来推断 coflow 关系。

## 主要贡献

CODA 提出了一个基于机器学习的应用无感 coflow 识别方案——通过多层次特征、距离度量学习和增量 R-DBSCAN 聚类，实现毫秒级、90%+ 准确率的在线 coflow 识别；同时设计了配套的错误容忍调度器，通过 Late Binding 和 Intra-Coflow Prioritization 两个机制掩盖剩余识别错误，使整体性能逼近需要手动标注的 Aalo 方案。

## 设计与实现

CODA 整体采用中心化的 Master-Agent 架构，识别和调度协同设计：识别端追求速度而非完美准确，调度端做容错来掩盖识别错误。

```mermaid
flowchart LR
    subgraph Agent["CODA Agent (每台主机)"]
        A1[监控TCP flow属性<br/>IP/Port/包级特征]
        A2[剪枝: 已结束/非TCP/<100KB]
        A3[执行调度<br/>tc HTB限速]
        A1 --> A2
    end
  
    subgraph Master["CODA Master (每△=10-100ms)"]
        subgraph ID["Application-Transparent Identifier"]
            M1[加权距离计算<br/>d=√﹙f_i-f_j﹚ᵀA﹙f_i-f_j﹚]
            M2[Incremental R-DBSCAN]
            M1 --> M2
        end
        subgraph SCH["Error-Tolerant Scheduler"]
            M3[Late Binding<br/>跨界flow延迟绑定]
            M4[Inter-Coflow D-CLAS]
            M5[Intra-Coflow MLFQ<br/>按剩余字节数]
            M3 --> M4 --> M5
        end
        ID --> SCH
    end
  
    subgraph Offline["离线 (一次性)"]
        O1[Testbed跑基准作业<br/>+ ground truth]
        O2[Distance Metric Learning<br/>学习权重矩阵A]
        O1 --> O2
    end
  
    Agent -- flow records --> Master
    Master -- 调度决策 --> Agent
    Offline -. 固定权重A .-> M1
```

### 多层次特征探索与剪枝

CODA 从四个层次挖掘可观测的特征。**Flow 级**采用经典四元组：开始时间 $S_{time}$、平均包大小 $M_{size}$、包大小方差 $V_{size}$、平均包间隔 $M_{int}$；流大小和持续时间被排除，因为要等 flow 结束才能获取，对调度已无用。**Community 级**基于"数据中心流量矩阵稀疏、大部分字节流转发生在固定节点子集内"的观察，用谱聚类把机器分成社区，定义二值距离 $D_{com}$（同社区 0、跨社区 1）。**Application 级**根据 Spark/Hadoop 源码的端口规则——Spark 中发往同一 executor 的 flow 共享目的 IP/Port 由此定义 $D_{prt}$；Hadoop 因所有作业共用 ShuffleHandler 端口 13562 而无效。**OS 级**（如 PID）虽有用但因**公有云无法访问租户 VM** 而被舍弃。

### 距离度量学习（DML）

由于 coflow 是临时性的相互关系（作业结束就消失，无法预定义类别），CODA 必须使用无监督学习。简单的欧氏距离会让噪声属性淹没有用信号，所以 CODA 引入加权距离 $d(f_i,f_j)=\sqrt{(f_i-f_j)^T A (f_i-f_j)}$，其中对角矩阵 $A$ 表示各属性权重。$A$ 通过离线优化学习：在 testbed 上运行 PageRank/WordCount 等基准、应用层提供 ground truth，求解一个让"同 coflow 的 flow 对距离总和最小、不同 coflow 的距离总和不小于 1"的优化问题（公式 1），用 Newton-Raphson 求解。学到的权重揭示了关键信号：**开始时间和社区距离是最有判别力的两个属性**（Spark 中权重分别为 3.825 和 5.431，其他几乎为 0）；包级属性除开始时间外几乎都没用；连作者预期有用的端口属性在 Spark 上权重也仅 0.217。这一过程实际起到了自动特征选择的作用，权重接近零的属性会被剪掉以加速在线识别。

### 增量式 Rough-DBSCAN 聚类

CODA 选择 DBSCAN 而非 K-means，原因有二：一是 coflow 数量动态变化、无法预先指定簇数 $k$；二是工作负载重尾分布——83% 的 coflow 是小 coflow（甚至单 flow），17% 的大 coflow 却占 99% 流量，K-means 倾向于均衡簇大小的策略会破坏小 coflow 识别。DBSCAN 基于密度概念，把"密集区域"视为一个簇、孤立点视为噪声，天然契合此场景。但其原始 $O(n^2)$ 复杂度扛不住毫秒级调度周期，所以 CODA 做了两层加速。

**第一层是 Rough-DBSCAN**：先扫一遍数据集，每个 flow 在半径 $\tau$ 内找代表性 leader，其他 flow 作为 follower 挂在最近 leader 下；然后只对 leader 集合（数量 $k \ll n$）跑 DBSCAN；最后按 leader-follower 关系展开簇。复杂度降为 $O(nk+k^2)$，理论上 $k$ 可被 $\tau$ 控制为常数。**第二层是增量化**：相邻调度周期间活跃 flow 变化很小，没必要每次重头聚类。Algorithm 1 只对新到的 flow $F_{new}$ 和离开的 flow $F_{lft}$ 做增量更新（找对应 leader、加入或移除 follower），再跑一次 R-DBSCAN，复杂度进一步降至 $O(mk+k^2)$，$m$ 是变化的 flow 数。实测下相比原版 DBSCAN 加速约 600 倍、相比 R-DBSCAN 再快 5 倍，准确率几乎无损。

### 错误容忍的调度器

即使 90%+ 准确率，剩下的错误若不处理会严重影响性能。CODA 把误分 flow 分为两类：Pioneer（被分到比真实父 coflow 更早调度的 coflow）和 Straggler（被分到更晚调度的 coflow）。论文分析指出 **Straggler 危害远大于 Pioneer**——因为 coflow 完成时间取决于最慢的 flow（木桶效应），高优先级 coflow 的 flow 变成 straggler 会被卡在低优先级队列里大幅拖慢整个 coflow，而 pioneer 至少不直接拖累父 coflow。

针对这两类错误 CODA 设计了两个机制。**Late Binding**：识别阶段对处于簇边界的"跨界 flow"暂时不强行分配，标记为可能属于多个 coflow；调度阶段再绑定到优先级更高的那个。这样若原分类正确则无影响，若原分类错误则把 straggler 转换成危害更小的 pioneer。**Intra-Coflow Prioritization**：在 coflow 内部用 MLFQ 按剩余字节数走类似 SRPT 的策略，使误分 flow 有更大概率提前完成。整体调度流程为：先按 coflow 优先级用 D-CLAS 分队列（inter-coflow），队列内按到达时间 FIFO；coflow 内部按字节数走 MLFQ（intra-coflow）；跨界 flow 应用延迟绑定。

### 实现与部署

每台服务器上运行轻量 CODA Agent（CPU 开销约 1%），通过 Java bytecode instrumentation hook 应用 I/O 来收集 flow 信息，每 $\Delta$（10-100ms）发给 Master；Agent 通过 Linux tc 的二级 HTB 令牌桶执行速率限制。Master 执行识别-调度循环并把决策发回 Agent。整个方案**不修改应用代码或交换机硬件**，对应用完全透明。Master/Agent 故障通过重启恢复，下一轮更新即可重建状态。

## 效果评估

实验在 40 台服务器 testbed 上做，配合大规模 trace-driven simulation，使用 Facebook 生产集群一小时 trace（含 500+ coflow、70 万 flow、大小 1MB-10TB、重尾分布）。

**识别准确率**：testbed 上 Facebook workload 达到 99% 精确率、97% 召回率；模拟下 Spark/Hadoop/混合负载均超过 90%；只在人为构造的极端场景（batch arrival 压缩 coflow 间到达时间、stretched arrival 拉长 flow 内到达时间）下降到 56-60%。**调度性能**：相比 per-flow fairness，平均 CCT 快 2.4×、95 分位快 5.1×；相比 Aalo（需手动标注）几乎持平。即使在 56% 极低识别准确率下，CODA 仍比 Aalo 只慢 1.8×、比 per-flow 快 1.5× 以上。错误容忍设计在挑战场景下带来 1.16× CCT 加速、把错误影响降低 40%。**消融实验**：DML 贡献约 40% 的识别准确率提升；增量化带来 600× 速度提升；Late Binding 贡献约 10% 的整体 CCT 改进，Intra-Coflow Prioritization 在小 coflow 上带来高达 30% 的改进；即使在识别完全失效时，仅靠 Intra-Coflow Prioritization 也能为小 coflow 带来 7.4× 加速。**可扩展性**：可扩展到 4 万台机器规模，控制面流量可控。

## 个人想法

应用无感的 coflow 识别确实是核心难点，在网卡池场景下调度的主要问题也还是识别 coflow。以及这个工作还是依靠在测试 bench 上训练，不过实际生产环境也许可以用一些常用负载的真实数据来训练，效果肯定会更好。